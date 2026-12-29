import { type Api, contentText, type Message, type Model, type SystemMessage } from '@earendil-works/pi-ai'
import { imageRefs, type PlayerMessage } from '../chats/images.ts'
import type { ChatParticipant } from '../chats/participant.ts'
import { DomainError } from '../i18n/index.ts'
import type { MacroState } from '../macros/engine.ts'
import { type PromptPolicy, requestParams, toolHeader } from '../providers/prompt.ts'
import type { SpeakerVariables } from '../variables/runtime.ts'
import { buildBlocks, planPrompts } from './blocks.ts'
import type { Round } from './context.ts'
import { type Customization, customize, requirePrepared } from './customize.ts'
import { draftPrompt } from './drafts.ts'
import type { GenerationPlan } from './generation.ts'
import { type HistoryInput, historyReport, playerMessage, visibleHistory } from './history.ts'
import { layoutSteps } from './layout.ts'
import { generationType, type Trigger } from './preset.ts'
import type { LoreEffects } from './store.ts'
import { budgetFields } from './templates.ts'
import type { TokenMeter } from './token-counter.ts'
import type { Result } from './work.ts'
import { prepareWorldInfo } from './world-info.ts'

export interface PromptInput extends HistoryInput {
  state?: MacroState
  system: SystemMessage
  retryMode?: 'swipe' | 'regenerate'
  images?: string[]
  operation: Trigger
  hint?: string
  player?: ChatParticipant
  model: Model<Api>
  generation: GenerationPlan
  policy: PromptPolicy
  meter?: TokenMeter
  hooks?: Customization
  variables?: SpeakerVariables
  now?: number
  seed?: string
  locale?: 'zh' | 'en'
  unresolved?: Set<string>
}

export function* compilePrompt(round: Round, index: number, input: PromptInput) {
  const { system, operation, model, hooks } = input
  const { speakers, cooling } = round.participants[index]!
  const { messages, text, scan, removed } = yield* input.dialogue.resolve(input)
  const preset = round.selected.preset
  const { generation, meter } = input
  const mode = generation.completion.processing
  const policy =
    mode && input.policy.structured
      ? {
          ...input.policy,
          format: {
            mode,
            user: speakers.user?.data.name ?? 'User',
            assistant: speakers.assistant?.data.name ?? 'NoBot',
            members: round.actors.map((a) => a.data.name),
          },
        }
      : input.policy
  if (mode && !input.policy.structured) generation.unsupported.push('processing')
  const { names, format } = input.dialogue
  const { history, indices } = visibleHistory(messages, format)
  const omitted = new Set<number>()
  if (removed.size)
    indices.forEach((original, index) => {
      if (removed.has(original)) omitted.add(index)
    })
  if (text !== undefined)
    history.push(
      playerMessage(
        policy.structured ? text.replaceAll('\r', '') : text,
        names === 'content' || names === 'completion' ? (speakers.user?.data.name ?? 'User') : undefined,
        input.images,
        names === 'completion',
      ),
    )
  if (operation === 'summarize' && !history.length) throw new DomainError('NOTHING_TO_SUMMARIZE')
  const { budget, unsupported } = generation
  const trigger = generationType(operation, input.retryMode)
  const plan = planPrompts(preset, operation, input.retryMode)
  const info = yield* prepareWorldInfo(round, index, {
    variables: input.variables,
    state: input.state,
    now: input.now ?? Date.now(),
    randomSeed: input.seed,
    locale: input.locale,
    fields: {
      input: text ?? '',
      model: model.id,
      ...budgetFields(budget),
    },
    previous: removed.size ? messages.filter((_, i) => !removed.has(i)) : messages,
    scan,
    meter,
    hooks,
    text,
    trigger,
    maxContext: Math.max(1, budget.window - budget.output),
    enabled: plan.enabled,
  })
  const draft =
    operation === 'impersonate' || operation === 'summarize'
      ? draftPrompt(round, operation, info, input.player, input.hint)
      : null
  const result = draft ?? buildBlocks(round, index, history, operation, info, policy.structured, plan)
  const completion = generation.completion
  const prefill = operation === 'impersonate' ? completion.impersonationPrefill : completion.prefill
  if (operation === 'continue' && completion.continuePrefill && history.at(-1)?.role === 'assistant') {
    const text = contentText(history.pop()!.content) + (completion.continuePostfix ?? ' ')
    result.blocks.push({
      id: 'continuePrefill',
      source: 'continuePrefill',
      text,
      role: 'assistant',
      placement: 'after',
      order: 0,
      priority: 100,
      required: true,
    })
  } else if (prefill && operation !== 'summarize') {
    const text = info.expand(prefill)
    if (text)
      result.blocks.push({
        id: 'assistantPrefill',
        source: 'assistantPrefill',
        text,
        role: 'assistant',
        placement: 'after',
        order: 0,
        priority: 100,
        required: true,
      })
  }
  // Providers run once per speaker. Tool rounds reuse their blocks, including asynchronous contributions.
  let pendingHooks =
    hooks && !draft && (hooks.flow.has('prompt') || hooks.flow.has('asyncPrompt') || hooks.flow.has('blocks'))
      ? customize(hooks, history, result)
      : undefined
  let pack: Result<ReturnType<typeof layoutSteps>> | undefined
  function* render(pending: Message[]) {
    requirePrepared(pendingHooks)
    pack ??= yield* layoutSteps(draft?.system ?? system, history, result.blocks, budget, meter, policy, omitted)
    const packed = yield* pack(pending)
    const source = input.historySource
    const coverage = source && historyReport(source, input.previous, indices, packed.omittedMessages, omitted)
    const injected = new Set(packed.placements.filter((p) => p.id === 'lore').map((p) => p.source))
    const labels = new Map(preset.prompts.map((p) => [p.identifier, p.name]))
    const excluded = [...result.excluded, ...packed.excluded].map(
      (entry): { id: string; reason: string; label?: string } =>
        entry.reason === 'budget' || entry.reason === 'hook' ? { ...entry, label: labels.get(entry.id) } : entry,
    )
    if (!model.input.includes('image') && packed.messages.some((m) => imageRefs(m)?.length))
      throw new DomainError('VISION_UNSUPPORTED')
    input.variables?.accept(packed.placements, [...result.excluded, ...packed.excluded], info.silent)
    const continued = operation === 'continue'
    const effects: LoreEffects = {
      turn: round.clock.turn,
      entries: [
        ...[...packed.effects, ...info.silentTimers].map((key) =>
          continued ? { key, continued, cooling: false } : key,
        ),
        ...cooling.map((key) => ({ key, continued, cooling: true })),
      ],
    }
    if (continued) {
      // A continuation updates the same message. Preserve existing effects without restarting their timers.
      for (const event of round.clock.latest)
        if (typeof event === 'string' || !event.continued || event.cooling) effects.entries.push(event)
    }
    return {
      messages: packed.messages,
      effects,
      report: {
        preset: round.selected.id,
        presetName: preset.name,
        revision: round.selected.revision,
        operation,
        trigger,
        includedMessages:
          history.length -
          packed.omittedMessages -
          packed.filteredMessages +
          Number(operation === 'continue' && completion.continuePrefill === true),
        // Save text only when requested. Never retain raw tool exchanges, headers, image bytes or reasoning.
        prompt:
          preset.keepPrompt && !pending.length
            ? packed.messages
                .filter((m) => !toolHeader(m) && m.role !== 'toolResult')
                .map((m) => ({
                  role: m.role,
                  ...(m.name && { name: m.name }),
                  content: contentText(m.content),
                }))
            : undefined,
        estimated: true,
        tokenSource: meter?.source ?? 'estimate',
        encoding: meter?.encoding,
        budget,
        tokens: packed.tokens,
        omittedMessages: packed.omittedMessages,
        coverage,
        ...(coverage?.unloaded && { historyTruncated: true }),
        placements: packed.placements.map((p) => ({ ...p, label: p.id === 'lore' ? undefined : labels.get(p.id) })),
        blockTokens: packed.blockTokens,
        activated: info.activated.map((item) => ({
          ...item,
          status: injected.has(item.key) ? 'included' : info.silent.has(item.key) ? 'variable' : 'omitted',
        })),
        excluded,
        unsupportedMacros: [...new Set([...(input.unresolved ?? []), ...result.unsupported])],
        unsupportedGeneration: unsupported,
      },
    }
  }
  return {
    render,
    policy,
    loreKeys: info.loreKeys,
    prepare: pendingHooks
      ? async (signal: AbortSignal) => {
          await pendingHooks!(signal)
          pendingHooks = undefined
        }
      : undefined,
    *preview() {
      const { messages, report } = yield* render([])
      return {
        ...report,
        requestParams: requestParams(model, generation, draft?.system ?? system),
        messages: (toolHeader(messages[0]) ? messages.slice(1) : messages).map((m) => ({
          role: m.role,
          ...(m.name && { name: m.name }),
          ...(m.role === 'user' && Array.isArray(m.content)
            ? { parts: m.content.flatMap((c) => (c.type === 'text' ? [c.text] : [])) }
            : {}),
          content: contentText(m.content),
          ...(imageRefs(m) && { images: imageRefs(m), ordered: (m as PlayerMessage).ordered }),
        })),
        tools: draft ? [] : (system.toolsAdded?.map((t) => t.name) ?? []),
      }
    },
  }
}

type CompiledPrompt = Result<ReturnType<typeof compilePrompt>>
export type PromptReport = Result<ReturnType<CompiledPrompt['render']>>['report'] & {
  speakerId?: string
  usage?: { inputTokens: number; outputTokens: number; cacheRead: number; cacheWrite: number }
}
