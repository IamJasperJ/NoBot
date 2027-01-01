import { contentText, type Message, type SystemMessage } from '@earendil-works/pi-ai'
import type { DraftRequest } from '../../shared/drafts.ts'
import type { PromptInjection, RequestTiming, WireResponse } from '../../shared/generation.ts'
import type { PromptFilter } from '../../shared/prompt-channel.ts'
import type { TextFile } from '../../shared/text-files.ts'
import { imageRefs, type PlayerMessage } from '../chats/images.ts'
import type { ChatParticipant } from '../chats/participant.ts'
import { withFiles } from '../chats/text-files.ts'
import { DomainError } from '../i18n/index.ts'
import type { MacroState } from '../macros/engine.ts'
import type { ResolvedModel } from '../providers/models.ts'
import { type PromptPolicy, prepareRequest, toolHeader } from '../providers/prompt.ts'
import type { SpeakerVariables } from '../variables/runtime.ts'
import { buildBlocks, planPrompts } from './blocks.ts'
import type { Calibration } from './calibration.ts'
import type { Round } from './context.ts'
import { type Customization, customize, type historyPrefix, requirePrepared } from './customize.ts'
import type { PromptState } from './dialogue-view.ts'
import { draftPrompt } from './drafts.ts'
import type { GenerationPlan } from './generation.ts'
import { type HistoryInput, historyReport, playerMessage, visibleHistory } from './history.ts'
import { layoutSteps } from './layout.ts'
import { generationType, type Trigger } from './preset.ts'
import { promptProjection } from './projection.ts'
import type { LoreEffects } from './store.ts'
import { budgetFields } from './templates.ts'
import type { TokenMeter } from './token-counter.ts'
import type { Result } from './work.ts'
import { prepareWorldInfo } from './world-info.ts'

export interface PromptInput extends HistoryInput {
  prefix?: ReturnType<typeof historyPrefix>
  injections?: readonly PromptInjection[]
  promptFilter?: PromptFilter
  promptVariables?: boolean
  promptState?: PromptState
  state?: MacroState
  system: SystemMessage
  retryMode?: 'swipe' | 'regenerate'
  images?: string[]
  files?: TextFile[]
  operation: Trigger
  draft?: DraftRequest
  hint?: string
  player?: ChatParticipant
  model: ResolvedModel
  generation: GenerationPlan
  policy: PromptPolicy
  calibration?: Calibration
  meter?: TokenMeter
  hooks?: Customization
  variables?: SpeakerVariables
  now?: number
  seed?: string
  locale?: 'zh' | 'en'
  unresolved?: Set<string>
}

export function* compilePrompt(round: Round, index: number, input: PromptInput) {
  const { operation, model, hooks } = input
  const task = operation === 'impersonate' || operation === 'summarize' ? operation : input.draft
  const system: SystemMessage = task ? { role: 'system', content: '', timestamp: 0 } : input.system
  const injections = input.injections?.length ? [...round.injections, ...input.injections] : round.injections
  const { speakers, cooling } = round.participants[index]!
  const { messages, text: projected, scan, removed } = yield* input.dialogue.resolve(input)
  const text = projected === undefined ? undefined : withFiles(projected, input.files)
  const preset = round.selected.preset
  const { generation, meter, calibration } = input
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
        input.policy.structured ? text.replaceAll('\r', '') : text,
        names === 'content' || names === 'completion' ? (speakers.user?.data.name ?? 'User') : undefined,
        input.images,
        names === 'completion',
      ),
    )
  if (operation === 'summarize' && !history.length) throw new DomainError('NOTHING_TO_SUMMARIZE')
  const { budget, unsupported } = generation
  const trigger = generationType(operation, input.retryMode)
  const plan = planPrompts(preset, operation, input.retryMode)
  const loreStart = performance.now()
  const info = yield* prepareWorldInfo(round, index, {
    projectWorld: input.dialogue.projectWorld,
    injections,
    variables: input.variables,
    state: input.state,
    now: input.now ?? Date.now(),
    randomSeed: input.seed,
    locale: input.locale,
    fields: {
      input: projected ?? '',
      model: model.id,
      ...budgetFields(budget),
    },
    previous: removed.size ? input.previous.filter((_, i) => !removed.has(i)) : input.previous,
    promptFilter: input.promptFilter,
    restored: input.promptState?.dialogue,
    scan,
    meter,
    hooks,
    text: input.projectedInput ?? input.text,
    trigger,
    quietPrompt: input.draft?.mode === 'context' ? input.draft.prompt : undefined,
    maxContext: Math.max(1, budget.window - budget.output),
    enabled: plan.enabled,
  })
  const loreMs = Math.round(performance.now() - loreStart)
  const result =
    task && (typeof task === 'string' || task.mode === 'raw')
      ? draftPrompt(round, task, info, input.player, input.hint)
      : buildBlocks(round, index, history, operation, info, input.policy.structured, plan, injections)
  if (input.prefix) {
    const replacement = input.prefix.render(history, omitted)
    hooks?.changes?.push({
      plugin: input.prefix.plugin,
      action: 'prefix',
      block: replacement.id,
      after: replacement.text.length,
    })
    result.blocks.push(replacement)
  }
  if (hooks?.changes)
    for (const item of input.injections ?? []) {
      const [, plugin] = item.id.split('/')
      if (plugin && item.position !== 'none')
        hooks.changes.push({ plugin, action: 'add', block: item.id, after: item.content.length })
    }
  if (input.draft?.mode === 'context') {
    result.blocks.push({
      id: 'quiet',
      source: 'quiet',
      text: input.draft.prompt,
      role: input.draft.role,
      placement: 'after',
      order: 100,
      priority: 100,
      required: true,
    })
  }
  const completion = generation.completion
  const prefill = operation === 'impersonate' ? completion.impersonationPrefill : completion.prefill
  const continuing = operation === 'continue' && history.at(-1)?.role === 'assistant'
  const target = continuing ? history.pop() : undefined
  // 续写对象是保留预算的末尾一组消息。先移出历史，再在所有有序提示块之后放回一次。
  if (target) {
    if (completion.continuePrefill) {
      const prefix = model.api === 'anthropic-messages' && prefill ? info.expand(prefill) : ''
      result.blocks.push({
        id: 'continuePrefill',
        source: 'continuePrefill',
        name: target.name,
        text: [prefix, contentText(target.content)].filter(Boolean).join('\n\n'),
        role: 'assistant',
        placement: 'after',
        order: 0,
        priority: 100,
        required: true,
      })
    }
  } else if (prefill && operation !== 'summarize' && operation !== 'quiet') {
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
    hooks && !task && (hooks.flow.has('prompt') || hooks.flow.has('asyncPrompt') || hooks.flow.has('blocks'))
      ? customize(hooks, history, result)
      : undefined
  const request = prepareRequest(model, generation, system, input.policy, {
    user: speakers.user?.data.name ?? 'User',
    assistant: speakers.assistant?.data.name ?? 'NoBot',
    members: round.actors.map((a) => a.data.name),
  })
  const { policy } = request
  const projection =
    input.promptFilter &&
    promptProjection({
      changes: hooks?.changes,
      state: input.promptState,
      allowVariables: input.promptVariables,
      filter: input.promptFilter,
      speaker: index,
      final: index === round.participants.length - 1 || !!input.hooks?.preview,
      previous: input.previous,
      source: input.historySource,
      indices,
      windowStart: input.dialogue.windowStart,
      shared: round.shared,
      continuing,
      request,
    })
  let pack: Result<ReturnType<typeof layoutSteps>> | undefined
  function* render(pending: Message[]) {
    requirePrepared(pendingHooks)
    pack ??= yield* layoutSteps(
      system,
      history,
      result.blocks,
      budget,
      meter,
      policy,
      omitted,
      projection,
      completion.continuePrefill ? undefined : target,
      calibration,
    )
    const packed = yield* pack(pending)
    const { sent, adjustments } = request.describe(packed)
    const source = input.historySource
    const coverage =
      source && historyReport(source, input.previous, indices, packed.omittedMessages, packed.filtered, input.dialogue)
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
        sent,
        preset: round.selected.id,
        presetName: preset.name,
        revision: round.selected.revision,
        operation,
        trigger,
        includedMessages: history.length - packed.omittedMessages - packed.filteredMessages + Number(continuing),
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
        tokens: packed.calibration ? Math.ceil(packed.tokens * packed.calibration.factor) : packed.tokens,
        ...(packed.calibration && { calibration: { ...packed.calibration, rawTokens: packed.tokens } }),
        ...(calibration && meter?.source === 'mixed' && { calibrationSkipped: 'mixed' as const }),
        omittedMessages: packed.omittedMessages,
        coverage,
        ...(coverage?.unloaded && { historyTruncated: true }),
        placements: packed.placements.map((p) => ({ ...p, label: p.id === 'lore' ? undefined : labels.get(p.id) })),
        blockTokens: packed.blockTokens,
        ...(info.scanReport && { loreScan: info.scanReport }),
        activated: info.activated.map((item) => ({
          ...item,
          status: injected.has(item.key) ? 'included' : info.silent.has(item.key) ? 'variable' : 'omitted',
        })),
        excluded,
        unsupportedMacros: [...new Set([...(input.unresolved ?? []), ...result.unsupported])],
        unsupportedGeneration: unsupported,
        ...(generation.stops.usage && { stopUsage: generation.stops.usage }),
        ...(adjustments.length && { adjustments }),
      },
    }
  }
  return {
    loreMs,
    render,
    state: input.promptState,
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
        ...(hooks?.changes?.length && { pluginChanges: hooks.changes }),
        requestParams: request.params,
        messages: (toolHeader(messages[0]) ? messages.slice(1) : messages).map((m) => ({
          role: m.role,
          ...(m.name && { name: m.name }),
          ...(m.prefix && { prefix: true }),
          ...(m.role === 'user' && Array.isArray(m.content)
            ? { parts: m.content.flatMap((c) => (c.type === 'text' ? [c.text] : [])) }
            : {}),
          content: contentText(m.content),
          ...(imageRefs(m) && { images: imageRefs(m), ordered: (m as PlayerMessage).ordered }),
        })),
        tools: system.toolsAdded?.map((t) => t.name) ?? [],
      }
    },
  }
}

type CompiledPrompt = Result<ReturnType<typeof compilePrompt>>
export type PromptReport = Result<ReturnType<CompiledPrompt['render']>>['report'] & {
  speakerId?: string
  timing?: RequestTiming
  prefixComparison?: { shared: number; before: number; after: number }
  received?: WireResponse
  usage?: { inputTokens: number; outputTokens: number; cacheRead: number; cacheWrite: number; reasoningTokens?: number }
}
