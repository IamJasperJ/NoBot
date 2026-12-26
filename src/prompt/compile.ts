import { type Api, contentText, type Message, type Model, type SystemMessage } from '@earendil-works/pi-ai'
import { imageRefs } from '../chats/images.ts'
import type { ChatParticipant } from '../chats/participant.ts'
import { DomainError } from '../i18n/index.ts'
import { type PromptPolicy, requestParams, toolHeader } from '../providers/prompt.ts'
import type { MacroRenderer } from '../regex/apply.ts'
import type { SpeakerVariables } from '../variables/runtime.ts'
import { buildBlocks } from './blocks.ts'
import type { Round } from './context.ts'
import { type Customization, customize, requirePrepared } from './customize.ts'
import { draftPrompt } from './drafts.ts'
import type { GenerationPlan } from './generation.ts'
import { contextMessages, playerMessage, visibleHistory } from './history.ts'
import { prepareLayout } from './layout.ts'
import type { Trigger } from './preset.ts'
import type { LoreEffects } from './store.ts'
import type { TokenMeter } from './token-counter.ts'
import { prepareWorldInfo } from './world-info.ts'

export interface PromptInput {
  system: SystemMessage
  previous: Message[]
  scanMessages?: Message[]
  historyTruncated?: boolean
  retryMode?: 'swipe' | 'regenerate'
  text?: string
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
  renderRegex?: MacroRenderer
  now?: number
  seed?: string
  locale?: 'zh' | 'en'
  unresolved?: Set<string>
}

export function compilePrompt(round: Round, index: number, input: PromptInput) {
  const { system, operation, model, hooks } = input
  const { speakers, cooling } = round.participants[index]!
  const { previous, text, scanMessages } = contextMessages(
    round.regex.filter((rule) => !('speakerId' in rule) || rule.speakerId === speakers.assistant?.id),
    input.previous,
    input.text,
    input.scanMessages,
    input.renderRegex,
  )
  const preset = round.selected.preset
  const { generation, policy, meter } = input
  const names = !policy.structured && preset.names === 'completion' ? 'content' : preset.names
  const history = visibleHistory(previous, names, speakers, round.actors.length > 1)
  if (text !== undefined)
    history.push(
      playerMessage(
        text,
        names === 'content' || names === 'completion' ? (speakers.user?.data.name ?? 'User') : undefined,
        input.images,
        names === 'completion',
      ),
    )
  if (operation === 'summarize' && !history.length) throw new DomainError('NOTHING_TO_SUMMARIZE')
  const { budget, unsupported } = generation
  const trigger = {
    ask: 'normal',
    follow: 'normal',
    retry: input.retryMode ?? 'swipe',
    continue: 'continue',
    impersonate: 'impersonate',
    summarize: 'quiet',
  }[operation]
  const info = prepareWorldInfo(round, index, {
    variables: input.variables,
    now: input.now ?? Date.now(),
    randomSeed: input.seed,
    locale: input.locale,
    fields: {
      input: text ?? '',
      model: model.id,
      maxcontext: String(budget.window),
      maxcontexttokens: String(budget.window),
      maxprompt: String(budget.available),
      maxprompttokens: String(budget.available),
      maxresponse: String(budget.output),
      maxresponsetokens: String(budget.output),
    },
    previous,
    scanMessages,
    meter,
    hooks,
    text,
    trigger,
    maxContext: Math.max(1, budget.window - budget.output),
    scanNote: preset.order.some((slot) => slot.identifier === 'authorsNote' && slot.enabled),
  })
  const draft =
    operation === 'impersonate' || operation === 'summarize'
      ? draftPrompt(round, operation, info, input.player, input.hint)
      : null
  const result = draft ?? buildBlocks(round, index, history, operation, info, policy.structured)
  // Providers run once per speaker. Tool rounds reuse their blocks, including asynchronous contributions.
  let pendingHooks =
    hooks && !draft && (hooks.flow.has('prompt') || hooks.flow.has('asyncPrompt') || hooks.flow.has('blocks'))
      ? customize(hooks, history, result)
      : undefined
  let pack: ReturnType<typeof prepareLayout> | undefined
  function render(pending: Message[]) {
    requirePrepared(pendingHooks)
    pack ??= prepareLayout(draft?.system ?? system, history, result.blocks, budget, meter, policy)
    const packed = pack(pending)
    if (!model.input.includes('image') && packed.messages.some((m) => imageRefs(m)?.length))
      throw new DomainError('VISION_UNSUPPORTED')
    input.variables?.accept(packed.placements, [...result.excluded, ...packed.excluded])
    const continued = operation === 'continue'
    const effects: LoreEffects = {
      turn: round.clock.turn,
      entries: [
        ...packed.effects.map((key) => (continued ? { key, continued, cooling: false } : key)),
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
        revision: round.selected.revision,
        operation,
        estimated: true,
        tokenSource: meter?.source ?? 'estimate',
        encoding: meter?.encoding,
        budget,
        tokens: packed.tokens,
        omittedMessages: packed.omittedMessages,
        ...(input.historyTruncated && { historyTruncated: true }),
        placements: packed.placements,
        excluded: [...result.excluded, ...packed.excluded],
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
    preview() {
      const { messages, report } = render([])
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
          ...(imageRefs(m) && { images: imageRefs(m) }),
        })),
        tools: draft ? [] : (system.toolsAdded?.map((t) => t.name) ?? []),
      }
    },
  }
}

export type PromptReport = ReturnType<ReturnType<typeof compilePrompt>['render']>['report'] & {
  speakerId?: string
  usage?: { inputTokens: number; outputTokens: number; cacheRead: number; cacheWrite: number }
}
