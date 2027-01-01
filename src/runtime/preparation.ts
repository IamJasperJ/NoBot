import type { Message } from '@earendil-works/pi-ai'
import type { GenerationContext, Operation } from '../../shared/generation.ts'
import { hasContent } from '../../shared/images.ts'
import { maxStopLength } from '../../shared/stops.ts'
import { imageRefs } from '../chats/images.ts'
import type { ChatCursor, ChatStore } from '../chats/store.ts'
import { withFiles } from '../chats/text-files.ts'
import { markCommand, type Transcript } from '../chats/transcript.ts'
import type { SpeakerContext } from '../hooks/bus.ts'
import type { HookFlow } from '../hooks/flow.ts'
import { speakerTools } from '../hooks/tools.ts'
import { DomainError } from '../i18n/index.ts'
import { isDraft, planTurn } from '../play/plan.ts'
import { compilePrompt } from '../prompt/compile.ts'
import { prepareRound } from '../prompt/context.ts'
import { type Customization, historyPrefix, selectHistory } from '../prompt/customize.ts'
import { generationSteps } from '../prompt/generation.ts'
import { isDialogue, prepareDialogue } from '../prompt/history.ts'
import { generationType } from '../prompt/preset.ts'
import type { PresetDraft } from '../prompt/store.ts'
import type { Result } from '../prompt/work.ts'
import { macroHistory } from '../prompt/world-info.ts'
import { imageInput } from './image-input.ts'
import { outputPolicy } from './output-policy.ts'

export interface TurnSource {
  store: ChatStore
  cursor?: ChatCursor
  worldId: number
  historyLimit: number | null
  historyMode: 'full' | 'visible'
  browser?: GenerationContext
  system: Message | undefined
}
export type PreparedTurn = Result<ReturnType<typeof prepareTurn>>

// Preview and execution run the same compiler against one immutable selection.
export function* prepareTurn(
  { store, cursor, worldId, historyLimit, historyMode, browser: projection, system }: TurnSource,
  request: Operation,
  model: string,
  preview = false,
  flow: HookFlow = store.hooks.snapshot(),
  draftPreset?: PresetDraft,
  selected = store.catalog.resolveModel(model),
) {
  const scope = { worldId, chatId: cursor?.id ?? null }
  const now = Date.now()
  const unresolved = new Set<string>()
  let input = request
  if (request.type === 'ask') {
    const images = request.images?.slice()
    if (images) store.validateImages(images)
    const text = flow.input({
      ...scope,
      preview,
      text: request.text,
      ...(images && { images: Object.freeze(images) }),
    })
    input = { ...request, text, images }
  }
  // Regeneration may need former participants. Other requests use only the active roster.
  // Select speakers and build prompts from the same snapshot.
  const draftRequest = input.type === 'quiet' ? input.request : undefined
  const raw = draftRequest?.mode === 'raw'
  const members = cursor && !raw ? store.participants.list(cursor, input.type !== 'retry') : []
  const plan = planTurn(store, cursor, input, members, flow, preview)
  const chat = plan.parent && cursor ? { ...cursor, leaf: plan.parent } : cursor
  const preferences = store.preferences.read()
  if (system?.role !== 'system') throw new DomainError('SYSTEM_PROMPT_MISSING')
  const { round, check } = yield* prepareRound(
    store,
    worldId,
    chat,
    selected,
    plan.speakers,
    input.type === 'ask',
    members,
    draftPreset,
    draftRequest,
  )
  const variableTurn = chat && !isDraft(input) ? store.variables.begin(chat) : undefined
  const { counter, policy } = round
  const preset = round.selected.preset
  const completionSettings =
    raw && draftRequest.reasoningEffort === 'none'
      ? { ...preset.completion, reasoningEffort: 'none' as const, reasoningMaxTokens: undefined, showThoughts: false }
      : preset.completion
  const prefix = chat && !isDraft(input) ? historyPrefix(store, chat, flow) : undefined
  // Draft preset previews only use device hints, never live browser projections.
  const browser: GenerationContext | undefined =
    input.type === 'quiet'
      ? undefined
      : draftPreset && projection
        ? { isMobile: projection.isMobile, firstDisplayed: projection.firstDisplayed }
        : projection
  const initial = [system]
  let loaded: Transcript | undefined
  const speakerContext = (index: number): SpeakerContext => {
    const pair = plan.speakers[index]!
    const speaker = input.type === 'impersonate' ? pair.user : pair.assistant
    return {
      ...scope,
      index,
      operation: index > 0 || input.type === 'auto' ? 'follow' : input.type,
      characterId: speaker?.characterId ?? null,
      participantId: speaker?.id ?? null,
    }
  }
  const compile = function* (index: number, previous: Message[], context = speakerContext(index)) {
    const settings = flow.settings(context, preview, model, round.selected.preset.generation)
    const generation = yield* generationSteps(
      selected,
      preferences,
      draftRequest?.maxTokens !== undefined ? { ...settings, maxTokens: draftRequest.maxTokens } : settings,
      counter,
      preset.samplingMode ?? (round.shared ? 'extended' : 'standard'),
      policy.structured,
      completionSettings,
    )
    const meter = generation.createMeter()
    const { available } = generation.budget
    // Restore only the persisted prefix. Preserve the current group's uncommitted player and replies.
    const staged = previous.slice(1 + (loaded?.messages.length ?? 0))
    const filtered = !raw && !!flow.matching('history', context).length
    const variables = variableTurn?.forPreset(context.characterId, round.selected.preset.temporaryVariables)
    const extensions = isDraft(input) ? undefined : speakerTools(flow, context, system, variables?.tool)
    // Multiple completions are siblings. A tool result, multi-speaker turn or a linear world cannot fork.
    if (
      (generation.completion.n ?? 1) > 1 &&
      (round.shared ||
        round.actors.length > 1 ||
        isDraft(input) ||
        input.type === 'continue' ||
        extensions ||
        system.toolsAdded?.length)
    ) {
      generation.unsupported.push('n')
      delete generation.completion.n
    }
    const hooks: Customization = {
      changes: preview ? [] : undefined,
      flow,
      chat,
      context,
      preview,
      replies: chat && flow.has('blocks') ? store.timeline.replies(chat) : undefined,
    }
    let visible = previous
    const calibratable =
      chat &&
      !draftPreset &&
      !isDraft(input) &&
      !extensions &&
      !system.toolsAdded?.length &&
      !(input.type === 'ask' && input.images?.length)
    const calibration =
      calibratable && meter?.encoding
        ? store.calibration.select(
            model,
            selected,
            chat,
            round.selected,
            generation,
            meter.encoding,
            context.participantId,
          )
        : undefined
    const pendingInput = index === 0 && input.type === 'ask'
    // Detect mixed input before reading an enlarged history. Macro and script output
    // is measured in the layout, never evaluated speculatively.
    if (index === 0 && input.type === 'ask' && calibration?.adjustment && meter)
      yield* meter.prefetch([withFiles(browser?.input ?? input.text, input.files)])
    const stagedCount = staged.filter(isDialogue).length
    let text: string | undefined
    let originalQuestion: string | undefined
    const renderer = store.macros(raw ? undefined : chat, {
      browser,
      trigger: generationType(context.operation, input.type === 'retry' ? input.mode : undefined),
      swipeMessageId: input.type === 'retry' ? input.id : undefined,
      pendingInput,
      useWindowRange: filtered,
      stagedCount,
      speaker: context.participantId ?? undefined,
      speakers: plan.speakers[index],
      variables,
      model,
      now,
      history: (role) => macroHistory(visible, now, role === 'assistant' ? text : undefined),
    })
    const dialogue = prepareDialogue(round, index, renderer.regex, browser, context.operation)
    if (!raw && chat && (!loaded || (loaded.truncated && historyLimit === null))) {
      // Only a whole-history hook needs all rows up front. Such a hook can
      // inspect ordering and must be invoked exactly once per speaker.
      loaded = yield* store.promptHistory(chat, historyLimit, historyMode, {
        remaining: prefix?.remaining,
        available,
        calibration: calibration?.adjustment,
        scanDepth: round.historyDepth,
        meter,
        whole: filtered,
        trackPositions: !!browser?.promptFilter,
        project: (page, offset, source) => dialogue.measure(page, offset + stagedCount + Number(pendingInput), source),
      })
      previous = [previous[0]!, ...loaded.messages, ...staged]
    }
    const commandInput = input.type === 'ask' ? input.commandInput : undefined
    // Later speakers see the staged question before its message ID is assigned.
    if (commandInput && loaded?.source && staged[0]?.role === 'user') markCommand(loaded.source, staged[0])
    visible = filtered ? selectHistory(hooks, previous) : previous
    if (index === 0 && input.type === 'ask') {
      text = input.expanded ? input.text : renderer.message(input.text, 'user', input.target, unresolved)
      if (!hasContent({ text, images: input.images, files: input.files })) throw new DomainError('EMPTY_MESSAGE')
      if (text !== input.text) originalQuestion = input.text
    }
    const { completion, stops } = generation
    const pair = plan.speakers[index]!
    if (stops.local.length && completion.expandStops !== false) {
      stops.replace(
        stops.local
          .map((value) => {
            const token = renderer.message(value, 'assistant', context.participantId)
            if (token.length > maxStopLength) throw new DomainError('INVALID_STOP_SEQUENCE')
            return token
          })
          .filter(Boolean),
      )
    }
    const sample =
      calibration && !visible.some((m) => imageRefs(m)?.length || m.role === 'toolResult') ? calibration : undefined
    const prompt = yield* compilePrompt(round, index, {
      prefix,
      calibration: sample?.adjustment,
      state: renderer.state,
      injections: browser?.injections,
      promptFilter: browser?.promptFilter,
      promptVariables: browser?.promptVariables,
      promptState: index === 0 && browser?.promptState ? { ...browser.promptState } : undefined,
      projectedInput: index === 0 && input.type === 'ask' ? browser?.input : undefined,
      commandInput,
      dialogue,
      policy,
      now,
      meter,
      historySource: loaded?.source,
      locale: preferences.language,
      seed: `${scope.worldId}/${scope.chatId ?? 0}/${chat?.leaf ?? 0}/${chat?.revision ?? 0}/${index}`,
      unresolved,
      system: extensions?.system ?? system,
      previous: visible,
      retryMode: input.type === 'retry' ? input.mode : undefined,
      scanMessages: visible === previous ? loaded?.scan?.concat(staged) : undefined,
      model: selected,
      generation,
      operation: context.operation,
      hooks,
      variables,
      text,
      files: index === 0 && input.type === 'ask' ? input.files : undefined,
      images: index === 0 && input.type === 'ask' ? input.images : undefined,
      draft: draftRequest,
      hint: input.type === 'impersonate' ? input.hint : undefined,
      player: input.type === 'impersonate' ? plan.speakers[0]?.user : undefined,
    })
    const prepareOutput = () =>
      outputPolicy(
        input.type === 'quiet' || input.type === 'summarize' ? {} : completion,
        stops.local,
        pair.user?.data.name ?? 'User',
        pair.assistant?.data.name ?? 'NoBot',
        round.actors.map((actor) => actor.data.name),
        input.type === 'impersonate',
      )
    return {
      generation,
      prompt,
      sample,
      extensions,
      variables,
      renderer,
      text,
      originalQuestion,
      previous,
      prepareOutput,
    }
  }
  return {
    input,
    plan,
    chat,
    initial,
    compile,
    speakerContext,
    check,
    flow,
    modelLabel: selected.name,
    toWire: imageInput(store.images),
  }
}
