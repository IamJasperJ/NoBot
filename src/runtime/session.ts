import { randomUUID } from 'node:crypto'
import { type AssistantMessage, contentText, type Message, type UserMessage } from '@earendil-works/pi-ai'
import type { GenerationContext, Operation } from '../../shared/generation.ts'
import { hasContent } from '../../shared/images.ts'
import { maxStopLength } from '../../shared/stops.ts'
import { imageRefs, type PlayerMessage } from '../chats/images.ts'
import { localReply, type Reply } from '../chats/message.ts'
import { type ParticipantChange, withSpeaker } from '../chats/participant.ts'
import type { ChatCursor, ChatStore } from '../chats/store.ts'
import { withFiles } from '../chats/text-files.ts'
import { historyPageSize, markCommand, type Transcript } from '../chats/transcript.ts'
import type { GenerationOutcome, SpeakerContext } from '../hooks/bus.ts'
import type { HookFlow } from '../hooks/flow.ts'
import { speakerTools } from '../hooks/tools.ts'
import { DomainError } from '../i18n/index.ts'
import { isDraft, planTurn } from '../play/plan.ts'
import { compilePrompt, type PromptReport } from '../prompt/compile.ts'
import { prepareRound } from '../prompt/context.ts'
import { historyPrefix, selectHistory } from '../prompt/customize.ts'
import { generationSteps } from '../prompt/generation.ts'
import { isDialogue, prepareDialogue, retainHistory } from '../prompt/history.ts'
import { capturePrefix } from '../prompt/prefix.ts'
import { generationType } from '../prompt/preset.ts'
import type { PresetDraft } from '../prompt/store.ts'
import { finish, type Result, runSteps } from '../prompt/work.ts'
import { macroHistory } from '../prompt/world-info.ts'
import { worldRules } from '../worlds/world.ts'
import { connectModel, createChatAgent, generationStream, readReply } from './agent.ts'
import { GenerationDeadline } from './deadline.ts'
import { GenerationTrace } from './diagnostics.ts'
import { imageInput } from './image-input.ts'
import { checkModelReply, ReplyStream } from './model-output.ts'
import { outputPolicy } from './output-policy.ts'

type GenerationStep = Exclude<Operation, { type: 'auto' }> | { type: 'auto'; count: 1 }

interface Generation {
  model: string
  speakerName?: string
  speakerId?: string
  index?: number
  count?: number
  startedAt: number
  finishedAt?: number
  outcome?: GenerationOutcome
  runId: string
  speaker?: SpeakerContext
  turns: number
  swipeTarget?: { id: number; revision: number }
  toolCalls: number
  toolRounds: number
  requests: number
}

export interface TurnSpeaker {
  id?: string
  name?: string
  index: number
  count: number
}

// Each chat owns one agent. A single question may require several model requests and tool calls.
export class ChatSession {
  readonly agent: ReturnType<typeof createChatAgent>
  readonly trace = new GenerationTrace()
  private generation?: Generation
  private readonly store: ChatStore
  private chat?: ChatCursor
  private worldId: number
  private readonly historyLimit: number | null
  private readonly restoreLimit: number
  private readonly replyListeners = new Set<(text: string) => void>()
  private readonly textListeners = new Set<(text: string) => void>()
  private stream?: ReplyStream
  private deadline?: GenerationDeadline
  private runningAbort?: AbortController
  private activeRequest?: { report: PromptReport; validate: (message: AssistantMessage) => void }
  private readonly promptListeners = new Set<(report: PromptReport) => void>()
  private readonly speakerListeners = new Set<(event: TurnSpeaker) => void>()

  private readonly browser?: GenerationContext
  private readonly historyMode: 'full' | 'visible'
  // The server restores visible dialogue while Pi handles tools for the current turn.
  // SDK callers can restore the full execution history.
  constructor(
    store: ChatStore,
    cursor?: ChatCursor,
    historyLimit = store.preferences.read().historyLimit,
    historyMode: 'full' | 'visible' = 'full',
    browser?: GenerationContext,
  ) {
    this.agent = createChatAgent(store.catalog)
    this.historyMode = historyMode
    this.browser = browser
    this.store = store
    this.historyLimit = historyLimit
    // HTTP requests wait for a model budget. Idle SDK sessions expose a small, tool-complete page.
    this.restoreLimit = historyMode === 'visible' ? 0 : (historyLimit ?? historyPageSize)
    this.worldId = cursor?.worldId ?? store.worlds.selectedId()
    const saved = cursor
      ? { cursor, messages: store.transcript(cursor, cursor.leaf, this.restoreLimit, historyMode) }
      : store.resume(this.worldId, this.restoreLimit)
    if (saved) this.restore(saved.cursor, saved.messages)
    this.agent.onResponse = ({ status }) => this.trace.response(status)
    let block = ''
    this.agent.subscribe((event) => {
      const run = this.generation
      if (!run || run.finishedAt !== undefined) return
      if (event.type === 'message_update') {
        this.deadline?.observe(event.assistantMessageEvent)
        this.trace.delta(event.assistantMessageEvent.type)
      }
      if (
        event.type === 'tool_execution_start' ||
        event.type === 'tool_execution_end' ||
        (event.type === 'tool_execution_update' && event.partialResult != null)
      )
        this.deadline?.local()
      if (event.type === 'message_end' && event.message.role === 'assistant' && run.speaker && this.activeRequest) {
        this.deadline?.local()
        const { report, validate } = this.activeRequest
        this.activeRequest = undefined
        this.trace.received(event.message)
        const metrics = this.trace.snapshot()
        report.sent = metrics.sent ?? report.sent
        report.received = metrics.received
        report.timing = metrics.timing
        const { input: inputTokens, output: outputTokens, cacheRead, cacheWrite } = event.message.usage
        const usage = { inputTokens, outputTokens, cacheRead, cacheWrite }
        report.usage =
          metrics.reasoningTokens === undefined ? usage : { ...usage, reasoningTokens: metrics.reasoningTokens }
        const hooks = this.store.hooks
        if (hooks.has('request.finished'))
          hooks.emit('request.finished', {
            ...run.speaker,
            runId: run.runId,
            request: run.requests,
            stopReason: event.message.stopReason,
            ...usage,
          })
        // Pi awaits message_end before dispatching the first tool in a batch.
        validate(event.message)
      }
      if (event.type === 'message_end' || event.type === 'turn_start') block = ''
      if (
        event.type === 'message_update' &&
        this.stream &&
        (this.textListeners.size || this.store.hooks.has('generation.text'))
      ) {
        const part = event.assistantMessageEvent
        if (part.type === 'text_delta') {
          block += part.delta
          this.streamText(part.delta)
        } else if (part.type === 'text_end') {
          // Some providers send the complete content only when the block ends.
          if (part.content.startsWith(block) && part.content.length > block.length)
            this.streamText(part.content.slice(block.length))
          block = ''
        }
      }
      if (event.type === 'turn_start') run.turns++
      if (event.type === 'tool_execution_start') {
        run.toolCalls++
        if (run.speaker && this.store.hooks.has('tool.started'))
          this.store.hooks.emit('tool.started', { ...run.speaker, runId: run.runId, name: event.toolName })
      }
      if (event.type === 'tool_execution_end' && run.speaker && this.store.hooks.has('tool.finished'))
        this.store.hooks.emit('tool.finished', {
          ...run.speaker,
          runId: run.runId,
          name: event.toolName,
          failed: event.isError,
        })
    })

    this.agent.finishTurn = ({ toolResults }) => {
      const run = this.generation
      if (!run) return
      if (run.outcome) return { action: 'end' }
      if (toolResults.length) run.toolRounds++
      if (run.toolRounds >= 3) {
        run.outcome = 'limit'
        return { action: 'end' }
      }
    }
  }

  // Expose only a summary of the current or latest run. Omit chat content and credentials.
  get status() {
    const run = this.generation
    if (!run) return undefined
    const elapsedMs = Math.round((run.finishedAt ?? performance.now()) - run.startedAt)
    return { ...run, elapsedMs }
  }

  get busy() {
    return this.generation !== undefined && this.generation.finishedAt === undefined
  }

  stop(reason: 'cancelled' | 'timeout' = 'cancelled') {
    const run = this.generation
    if (!run || run.outcome) return
    run.outcome = reason
    this.runningAbort?.abort()
    this.agent.abort()
  }

  clear() {
    if (this.busy) throw new DomainError('SESSION_BUSY')
    this.store.newChat(this.worldId)
    this.chat = undefined
    this.agent.reset()
    this.generation = undefined
  }

  get currentChat() {
    return this.chat
  }

  listChats() {
    return this.store.timeline.list(this.worldId)
  }

  history() {
    return this.chat ? this.store.history(this.chat) : []
  }

  branches() {
    return this.chat ? this.store.branches(this.chat) : []
  }

  get participants() {
    return this.chat ? this.store.participants.list(this.chat) : []
  }

  // Stream only visible text so reasoning and tool arguments stay out of the reply.
  onText(append: (text: string) => void) {
    this.textListeners.add(append)
    return () => this.textListeners.delete(append)
  }

  // Streaming deltas are provisional. Consumers replace a draft when final macro expansion changes it.
  onReply(listener: (text: string) => void) {
    this.replyListeners.add(listener)
    return () => this.replyListeners.delete(listener)
  }

  private streamText(delta: string) {
    const text = this.stream?.append(delta)
    if (text) this.publishText(text)
  }

  private publishText(text: string) {
    const run = this.generation
    if (run?.speaker && this.store.hooks.has('generation.text'))
      this.store.hooks.emit('generation.text', { ...run.speaker, runId: run.runId, text, buffered: !this.stream })
    for (const listener of this.textListeners) listener(text)
  }

  changeParticipant(change: ParticipantChange) {
    if (this.busy) throw new DomainError('SESSION_BUSY')
    this.chat = this.store.changeParticipant(this.chat, this.worldId, change)
  }

  get currentWorldId() {
    return this.worldId
  }

  get syncWorldTime() {
    return this.chat?.syncWorldTime ?? worldRules(this.worldId).syncWorldTime
  }

  get worldTime() {
    return this.syncWorldTime ? this.store.worlds.get(this.worldId).worldTime : null
  }

  useWorld(id: number) {
    if (this.busy) throw new DomainError('SESSION_BUSY')
    const saved = this.store.resume(id, this.restoreLimit)
    this.store.selectWorld(id)
    this.worldId = id
    // Clear the previous world's context even if the destination has no chats.
    this.restore(saved?.cursor, saved?.messages ?? [])
  }

  setTimeSync(sync: boolean) {
    if (this.busy) throw new DomainError('SESSION_BUSY')
    if (!this.chat) throw new DomainError('SAVED_CHAT_REQUIRED')
    this.chat = this.store.configure(this.chat, { syncWorldTime: sync })
  }

  private restore(cursor: ChatCursor | undefined, messages: Message[]) {
    this.agent.reset()
    this.agent.state.messages = [...this.agent.state.messages, ...messages]
    this.chat = cursor
    this.generation = undefined
  }

  open(id: number) {
    if (this.busy) throw new DomainError('SESSION_BUSY')
    const { cursor, messages } = this.store.open(id, this.worldId, this.restoreLimit)
    this.restore(cursor, messages)
  }

  switchTo(id: number) {
    if (this.busy) throw new DomainError('SESSION_BUSY')
    if (!this.chat) throw new DomainError('CHAT_EMPTY')
    const { cursor, messages } = this.store.switchTo(this.chat, id, true, this.restoreLimit)
    this.restore(cursor, messages)
  }

  edit(id: number, text: string) {
    if (this.busy) throw new DomainError('SESSION_BUSY')
    if (!this.chat) throw new DomainError('CHAT_EMPTY')
    const { cursor, messages } = this.store.edit(this.chat, id, text, true, this.restoreLimit)
    this.restore(cursor, messages)
  }

  onSpeaker(listener: (event: TurnSpeaker) => void) {
    this.speakerListeners.add(listener)
    return () => this.speakerListeners.delete(listener)
  }

  ask(model: string, question: string, target?: string, images?: string[]) {
    return this.generate(model, { type: 'ask', text: question, target, images })
  }

  retry(model: string, replyId?: number, mode: 'swipe' | 'regenerate' = 'swipe') {
    return this.generate(model, { type: 'retry', mode, id: replyId ?? this.chat?.leaf ?? 0 })
  }

  follow(model: string, target?: string) {
    return this.generate(model, { type: 'follow', target })
  }

  onPrompt(listener: (report: PromptReport) => void) {
    this.promptListeners.add(listener)
    return () => this.promptListeners.delete(listener)
  }

  extend(model: string) {
    return this.generate(model, { type: 'continue' })
  }

  impersonate(model: string, hint?: string) {
    return this.generate(model, { type: 'impersonate', hint })
  }

  summarize(model: string) {
    return this.generate(model, { type: 'summarize' })
  }

  autoStep(model: string) {
    return this.generate(model, { type: 'auto', count: 1 })
  }

  private *prepare(
    request: Operation,
    model: string,
    preview = false,
    flow: HookFlow = this.store.hooks.snapshot(),
    draftPreset?: PresetDraft,
    selected = this.store.catalog.resolveModel(model),
  ) {
    const scope = { worldId: this.worldId, chatId: this.chat?.id ?? null }
    const now = Date.now()
    const unresolved = new Set<string>()
    let input = request
    if (request.type === 'ask') {
      const images = request.images?.slice()
      if (images) this.store.validateImages(images)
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
    const members = this.chat && !raw ? this.store.participants.list(this.chat, input.type !== 'retry') : []
    const plan = planTurn(this.store, this.chat, input, members, flow, preview)
    const chat = plan.parent && this.chat ? { ...this.chat, leaf: plan.parent } : this.chat
    const preferences = this.store.preferences.read()
    const system = this.agent.state.messages[0]
    if (system?.role !== 'system') throw new DomainError('SYSTEM_PROMPT_MISSING')
    const { round, check } = yield* prepareRound(
      this.store,
      this.worldId,
      chat,
      selected,
      plan.speakers,
      input.type === 'ask',
      members,
      draftPreset,
      draftRequest,
    )
    const variableTurn = chat && !isDraft(input) ? this.store.variables.begin(chat) : undefined
    const { counter, policy } = round
    const preset = round.selected.preset
    const completionSettings =
      raw && draftRequest.reasoningEffort === 'none'
        ? { ...preset.completion, reasoningEffort: 'none' as const, reasoningMaxTokens: undefined, showThoughts: false }
        : preset.completion
    const { store, historyLimit, historyMode } = this
    const prefix = chat && !isDraft(input) ? historyPrefix(store, chat, flow) : undefined
    // 试算仅参考设备信息。完整预览和正式生成才可使用已授权的浏览器投影。
    const browser: GenerationContext | undefined =
      input.type === 'quiet'
        ? undefined
        : draftPreset && this.browser
          ? { isMobile: this.browser.isMobile, firstDisplayed: this.browser.firstDisplayed }
          : this.browser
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
      const hooks = {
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
          project: (page, offset, source) =>
            dialogue.measure(page, offset + stagedCount + Number(pendingInput), source),
        })
        previous = [previous[0]!, ...loaded.messages, ...staged]
      }
      const commandInput = input.type === 'ask' ? input.commandInput : undefined
      // 后续发言人读取同一轮尚未分配消息 ID 的提问。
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
      toWire: imageInput(this.store.images),
    }
  }

  // Preview only the next request because later speakers depend on replies that do not exist yet.
  // This path neither reads credentials nor calls the model.
  private *previewPlan(model: string, op: Operation, draftPreset?: PresetDraft) {
    if (this.busy) throw new DomainError('SESSION_BUSY')
    const { plan, initial, compile, check, modelLabel } = yield* this.prepare(op, model, true, undefined, draftPreset)
    return {
      pages: compile(0, initial),
      check,
      metadata: { model, modelLabel, speakers: plan.speakers.map((s) => s.assistant?.id ?? null) },
    }
  }

  preview(model: string, op: Operation) {
    const { pages, metadata } = finish(this.previewPlan(model, op))
    const { prompt } = finish(pages)
    return { ...metadata, ...finish(prompt.preview()) }
  }

  async previewAsync(model: string, op: Operation, signal = AbortSignal.timeout(60000), draftPreset?: PresetDraft) {
    signal.throwIfAborted()
    const { pages, check, metadata } = await runSteps(this.previewPlan(model, op, draftPreset), signal)
    const { prompt } = await runSteps(pages, signal, check)
    if (prompt.prepare) {
      await prompt.prepare(signal)
      signal.throwIfAborted()
      check()
    }
    return { ...metadata, ...(await runSteps(prompt.preview(), signal, check)) }
  }

  private checkOutcome(run: Generation) {
    if (run.outcome === 'timeout') throw new DomainError('GENERATION_TIMEOUT')
    if (run.outcome === 'limit') throw new DomainError('TOOL_ROUND_LIMIT')
    if (run.outcome === 'cancelled') throw new DomainError('GENERATION_CANCELLED')
  }

  // Install the speaker's Pi callbacks only for this invocation, including its tool continuations.
  private async runSpeaker(
    run: Generation,
    turn: Result<ReturnType<ChatSession['prepare']>>,
    index: number,
    auth: Awaited<ReturnType<typeof connectModel>>,
    signal: AbortSignal,
  ) {
    const { input, plan, compile, speakerContext, check, flow } = turn
    const { runId, model } = run
    const speakers = plan.speakers[index]!
    const draft = isDraft(input)
    const hooks = this.store.hooks
    const beforeTool = this.agent.beforeToolCall
    const tools = this.agent.state.tools
    const system = this.agent.state.messages[0]!
    const speaker = input.type === 'impersonate' ? speakers.user : speakers.assistant
    run.speakerId = speaker?.id
    run.speakerName = speaker?.data.name
    run.index = index
    run.count = plan.speakers.length
    run.toolRounds = 0
    run.requests = 0
    this.trace.reset(index === 0 ? run.startedAt : performance.now())
    const toolStart = run.toolCalls
    run.speaker = Object.freeze(speakerContext(index))
    const target = { ...run.speaker, runId }
    const deadline = new GenerationDeadline(
      auth.model.timeouts,
      (timeout) => {
        this.trace.timeout(timeout)
        this.stop('timeout')
      },
      () => this.trace.firstOutput(),
    )
    this.deadline = deadline
    let completed = false
    try {
      if (hooks.has('speaker.started')) hooks.emit('speaker.started', { ...run.speaker, runId, count: run.count })
      for (const listener of this.speakerListeners)
        listener({ id: run.speakerId, name: run.speakerName, index, count: run.count })
      this.checkOutcome(run)
      const fresh = index === 0 && input.type === 'ask'
      const filter = draft ? undefined : flow.reply(run.speaker)
      const gated = !draft && flow.matching('commit', target).length > 0
      const {
        prompt,
        generation,
        sample,
        extensions,
        variables,
        renderer,
        text,
        originalQuestion,
        previous,
        prepareOutput,
      } = await runSteps(compile(index, this.agent.state.messages, run.speaker), signal, check)
      this.agent.state.messages = previous
      const start = previous.length
      const continuing = plan.parent !== undefined && previous.at(-1)?.role === 'user'
      let output: ReturnType<typeof prepareOutput>
      let guardError: unknown
      const { stream, alternatives } = generationStream(
        generation,
        prompt.policy,
        auth,
        this.trace,
        (error, status) => {
          this.trace.response(status)
          guardError = error
        },
        deadline,
      )
      this.agent.streamFunction = stream
      this.agent.state.thinkingLevel = generation.thinking
      const validate = (message: AssistantMessage) => {
        try {
          checkModelReply(message, this.agent.state.tools, alternatives)
        } catch (error) {
          // Pi converts listener failures to generic error messages. Retain the original domain error.
          guardError = error
          throw error
        }
      }
      if (prompt.prepare) {
        await prompt.prepare(signal)
        check()
      }
      if (hooks.has('lore.activated')) hooks.emit('lore.activated', { ...target, keys: Object.freeze(prompt.loreKeys) })
      const fail = (error: unknown) => {
        guardError ??= error
        this.agent.abort()
      }
      if (extensions) {
        this.agent.state.tools = [...tools, ...extensions.bind(runId, signal, fail)]
        this.agent.state.messages[0] = extensions.system
      }
      if (flow.has('tool'))
        this.agent.beforeToolCall = async (ctx, piSignal) => {
          try {
            await flow.allow('tool', { ...target, name: ctx.toolCall.name }, signal)
            check()
            return beforeTool?.(ctx, piSignal)
          } catch (error) {
            fail(error)
            return { block: true, terminate: true, reason: 'Tool execution was denied.' }
          }
        }
      this.checkOutcome(run)
      const reports: PromptReport[] = []
      let loreEffects: Reply['loreEffects']
      // Append only this speaker's tool steps after the first call.
      // This avoids repeating prompts or exposing another speaker's tool results.
      const offset = start + Number(fresh)
      this.agent.transformContext = async (messages) => {
        this.checkOutcome(run)
        this.trace.request(run.requests + 1, run.requests ? undefined : prompt.loreMs)
        try {
          const {
            messages: wire,
            effects,
            report,
          } = await runSteps(prompt.render(messages.slice(offset)), signal, check)
          // Resolve once after request hooks have finalized the stop strings. Tool rounds share the policy.
          if (!run.requests) {
            output = prepareOutput()
            if (draft || (!filter && !gated && !extensions && !tools.length)) this.stream = new ReplyStream(output)
          }
          const request = { ...target, request: run.requests + 1, model, tokens: report.tokens }
          if (flow.has('request')) {
            await flow.allow('request', request, signal)
            check()
          }
          this.checkOutcome(run)
          run.requests++
          loreEffects = effects
          const receipt = { ...report, speakerId: run.speakerId }
          if (!draft) {
            const key = await this.store.catalog.vault.promptKey()
            this.checkOutcome(run)
            capturePrefix(receipt, wire, key)
          }
          this.activeRequest = { report: receipt, validate }
          reports.push(receipt)
          for (const listener of this.promptListeners) listener(receipt)
          if (hooks.has('request.started'))
            hooks.emit('request.started', { ...request, tokenSource: report.tokenSource })
          return turn.toWire(wire)
        } catch (error) {
          // Preserve local validation errors before Pi wraps them as generic model failures.
          guardError = error
          throw error
        }
      }
      if (continuing) await this.agent.continue()
      // Use the compiled messages for follow-ups, continuations, and drafts without inventing player input.
      else if (text !== undefined) await this.agent.prompt(text)
      else await this.agent.prompt([])
      this.checkOutcome(run)
      if (guardError) throw guardError
      const last = this.agent.state.messages.at(-1)
      if (last?.role !== 'assistant') throw new DomainError('MISSING_ASSISTANT_MESSAGE')
      if (last.stopReason === 'error') sample?.reset()
      const result = readReply(last, auth.oauth, this.trace)
      let reply = result.reply
      const original = result.text
      // Use the same processing and diagnostics for every visible alternative.
      const expand =
        draft && !output
          ? undefined
          : (value: string) => {
              const cleaned = output ? output.clean(value) : value
              if (output && !cleaned.trim()) throw new DomainError('EMPTY_PROCESSED_REPLY')
              return draft ? cleaned : renderer.message(cleaned, 'assistant', run.speakerId)
            }
      const { source, final } = this.trace.render(original, filter, expand)
      if (final !== original) {
        reply = { ...reply, content: [{ type: 'text', text: final }] }
        delete reply.responseId
        this.agent.state.messages[this.agent.state.messages.length - 1] = reply
      }
      this.checkOutcome(run)
      if (gated) {
        await flow.allow('commit', { ...target, text: contentText(reply.content) }, signal)
        this.checkOutcome(run)
        check()
      }
      const siblings = []
      for (const alternative of alternatives) {
        const { source: raw, final: text } = this.trace.render(alternative.text, filter, expand)
        if (gated) {
          await flow.allow('commit', { ...target, text }, signal)
          this.checkOutcome(run)
          check()
        }
        // The provider reports combined usage once on the selected reply.
        const step = localReply(text, reply.timestamp)
        step.provider = reply.provider
        step.api = reply.api
        step.model = reply.model
        step.stopReason = alternative.truncated ? 'length' : 'stop'
        siblings.push({ steps: [step], original: raw === text ? undefined : raw })
      }
      const remainder = this.stream ? this.stream.finish(result.reply.content) : final
      if (remainder) this.publishText(remainder)
      for (const listener of this.replyListeners) listener(final)
      this.checkOutcome(run)
      let question: PlayerMessage | undefined
      const added = this.agent.state.messages.slice(start)
      if (added[0]?.role === 'user') {
        const user = added.shift() as UserMessage
        if (fresh && text !== undefined)
          question = {
            ...user,
            content: text,
            ...(input.files && { files: input.files }),
            ...(input.images && { images: input.images }),
          }
      }
      this.agent.state.messages.splice(
        start,
        this.agent.state.messages.length - start,
        ...(question ? [withSpeaker(question, speakers.user?.data.name)] : []),
        ...added.map((step) => withSpeaker(step, run.speakerName, run.speakerId)),
      )

      if (sample && reports.length === 1) sample.observe(reports[0]!)
      completed = true
      return {
        question,
        originalQuestion,
        reply,
        record: {
          speaker,
          steps: added,
          separator: generation.completion.continuePostfix,
          promptState: prompt.state,
          reports,
          siblings,
          original: source === final ? undefined : source,
          loreEffects,
          variableWrites: variables?.writes,
        },
      }
    } finally {
      deadline.close()
      this.deadline = undefined
      this.stream = undefined
      this.activeRequest = undefined
      this.agent.beforeToolCall = beforeTool
      this.agent.transformContext = undefined
      if (this.agent.state.tools !== tools) this.agent.state.tools = tools
      this.agent.state.messages[0] = system
      if (hooks.has('speaker.finished'))
        hooks.emit('speaker.finished', {
          ...target,
          requests: run.requests,
          toolCalls: run.toolCalls - toolStart,
          outcome: completed ? 'completed' : (run.outcome ?? 'failed'),
        })
    }
  }

  async generate(
    model: string,
    request: GenerationStep,
    runId: string = randomUUID(),
    flow: HookFlow = this.store.hooks.snapshot(),
  ) {
    if (this.busy) throw new DomainError('SESSION_BUSY')
    const run: Generation = {
      requests: 0,
      runId,
      model,
      startedAt: performance.now(),
      turns: 0,
      toolCalls: 0,
      toolRounds: 0,
    }
    this.generation = run
    this.trace.reset()
    this.runningAbort = new AbortController()
    const signal = this.runningAbort.signal
    const previous = this.agent.state.messages.slice()
    const tools = this.agent.state.tools
    const draft = isDraft(request)
    const hooks = this.store.hooks
    const scope = { worldId: this.worldId, chatId: this.chat?.id ?? null, runId, operation: request.type }
    let originalQuestion: string | undefined
    const replies: Reply[] = []
    let question: PlayerMessage | undefined
    let reply: AssistantMessage | undefined
    try {
      hooks.emit('generation.started', scope)
      this.checkOutcome(run)
      const auth = await connectModel(model, this.store.catalog)
      const turn = await runSteps(this.prepare(request, model, false, flow, undefined, auth.model), signal)
      const { input, plan, chat, initial, check } = turn
      this.agent.state.model = auth.model
      this.agent.getApiKey = () => auth.apiKey
      if (draft) this.agent.state.tools = []
      this.agent.state.messages = draft ? [{ role: 'system', content: '', timestamp: 0 }, ...initial.slice(1)] : initial
      this.agent.sessionId = chat
        ? `nobot-${this.store.catalog.userId ?? 'local'}-${chat.worldId}-${chat.id}`
        : undefined
      for (const index of plan.speakers.keys()) {
        this.checkOutcome(run)
        const result = await this.runSpeaker(run, turn, index, auth, signal)
        this.checkOutcome(run)
        question ??= result.question
        originalQuestion ??= result.originalQuestion
        reply = result.reply
        replies.push(result.record)
      }
      if (!reply) throw new DomainError('NO_SPEAKER')
      if (draft) {
        check()
        this.agent.state.messages = previous
      }
      const store = this.store
      if (!draft)
        this.chat = store.transaction(() => {
          check()
          store.modelLibrary.use(model)
          if (this.chat) store.metadata.consumePrompts(this.chat)
          if (input.type === 'continue') {
            const reply = replies[0]!
            const next = store.play.extend(this.chat!, reply)
            store.recordReports(next, next.leaf!, reply)
            if (reply.loreEffects) store.prompts.record(next.leaf!, reply.loreEffects)
            if (reply.variableWrites?.length) store.variables.record(next, reply.variableWrites)
            const system = previous[0]!
            this.agent.state.messages = [
              system,
              ...store.transcript(next, next.leaf, this.restoreLimit, this.historyMode),
            ]
            return next
          }
          return store.saveRound(
            this.chat,
            question && input.type === 'ask' && input.commandInput ? { ...question, commandInput: true } : question,
            replies,
            this.worldId,
            plan.speakers[0]?.user,
            plan.parent,
            originalQuestion,
          )
        })
      if (!draft && this.historyLimit !== null)
        this.agent.state.messages = retainHistory(this.agent.state.messages, this.historyLimit)
      // Authorize a follow-up only for one new reply. Do not replay tools or multiply a multi-choice request.
      if (
        this.chat?.leaf &&
        worldRules(this.worldId).allowBranches &&
        (input.type === 'ask' || input.type === 'follow' || input.type === 'retry') &&
        replies.length === 1 &&
        !replies[0]!.siblings?.length &&
        !run.toolCalls
      )
        run.swipeTarget = { id: this.chat.leaf, revision: this.chat.revision }
      run.outcome = 'completed'
      return reply
    } catch (error) {
      run.outcome ??= 'failed'
      this.agent.state.messages = previous
      this.checkOutcome(run)
      throw error
    } finally {
      this.runningAbort = undefined
      this.agent.getApiKey = undefined
      if (draft) this.agent.state.tools = tools
      run.finishedAt = performance.now()
      if (hooks.has('generation.finished'))
        hooks.emit('generation.finished', {
          ...scope,
          chatId: this.chat?.id ?? null,
          outcome: run.outcome ?? 'failed',
          elapsedMs: Math.round(run.finishedAt - run.startedAt),
          toolCalls: run.toolCalls,
        })
    }
  }
}
