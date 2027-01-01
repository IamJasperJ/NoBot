import { randomUUID } from 'node:crypto'
import type { AssistantMessage, Message } from '@earendil-works/pi-ai'
import type { GenerationContext, Operation } from '../../shared/generation.ts'
import type { PlayerMessage } from '../chats/images.ts'
import type { Reply } from '../chats/message.ts'
import type { ParticipantChange } from '../chats/participant.ts'
import type { ChatCursor, ChatStore } from '../chats/store.ts'
import { historyPageSize } from '../chats/transcript.ts'
import type { HookFlow } from '../hooks/flow.ts'
import { DomainError } from '../i18n/index.ts'
import { isDraft } from '../play/plan.ts'
import type { PromptReport } from '../prompt/compile.ts'
import { retainHistory } from '../prompt/history.ts'
import type { PresetDraft } from '../prompt/store.ts'
import { finish, runSteps } from '../prompt/work.ts'
import { worldRules } from '../worlds/world.ts'
import { connectModel } from './agent.ts'
import { commitTurn } from './commit.ts'
import { checkOutcome, type Generation, SpeakerExecution, type TurnSpeaker } from './execution.ts'
import { prepareTurn, type TurnSource } from './preparation.ts'

export type { TurnSpeaker } from './execution.ts'

type GenerationStep = Exclude<Operation, { type: 'auto' }> | { type: 'auto'; count: 1 }

// Each chat owns one agent. A single question may require several model requests and tool calls.
export class ChatSession {
  private readonly execution: SpeakerExecution
  get agent() {
    return this.execution.agent
  }
  get trace() {
    return this.execution.trace
  }
  private generation?: Generation
  private readonly store: ChatStore
  private chat?: ChatCursor
  private worldId: number
  private readonly historyLimit: number | null
  private readonly restoreLimit: number

  private runningAbort?: AbortController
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
    this.execution = new SpeakerExecution(store, (reason) => this.stop(reason))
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
    this.execution.textListeners.add(append)
    return () => this.execution.textListeners.delete(append)
  }

  // Streaming deltas are provisional. Consumers replace a draft when final macro expansion changes it.
  onReply(listener: (text: string) => void) {
    this.execution.replyListeners.add(listener)
    return () => this.execution.replyListeners.delete(listener)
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
    this.execution.speakerListeners.add(listener)
    return () => this.execution.speakerListeners.delete(listener)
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
    this.execution.promptListeners.add(listener)
    return () => this.execution.promptListeners.delete(listener)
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

  private source(): TurnSource {
    return {
      store: this.store,
      cursor: this.chat,
      worldId: this.worldId,
      historyLimit: this.historyLimit,
      historyMode: this.historyMode,
      browser: this.browser,
      system: this.agent.state.messages[0],
    }
  }
  // Preview only the next request because later speakers depend on replies that do not exist yet.
  // This path neither reads credentials nor calls the model.
  private *previewPlan(model: string, op: Operation, draftPreset?: PresetDraft) {
    if (this.busy) throw new DomainError('SESSION_BUSY')
    const { plan, initial, compile, check, modelLabel } = yield* prepareTurn(
      this.source(),
      op,
      model,
      true,
      undefined,
      draftPreset,
    )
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
      checkOutcome(run)
      const auth = await connectModel(model, this.store.catalog)
      const turn = await runSteps(
        prepareTurn(this.source(), request, model, false, flow, undefined, auth.model),
        signal,
      )
      const { input, plan, chat, initial, check } = turn
      this.agent.state.model = auth.model
      this.agent.getApiKey = () => auth.apiKey
      if (draft) this.agent.state.tools = []
      this.agent.state.messages = draft ? [{ role: 'system', content: '', timestamp: 0 }, ...initial.slice(1)] : initial
      this.agent.sessionId = chat
        ? `nobot-${this.store.catalog.userId ?? 'local'}-${chat.worldId}-${chat.id}`
        : undefined
      for (const index of plan.speakers.keys()) {
        checkOutcome(run)
        const result = await this.execution.runSpeaker(run, turn, index, auth, signal)
        checkOutcome(run)
        question ??= result.question
        originalQuestion ??= result.originalQuestion
        reply = result.reply
        replies.push(result.record)
      }
      if (!reply) throw new DomainError('NO_SPEAKER')
      if (draft) {
        check()
        this.agent.state.messages = previous
      } else {
        const saved = commitTurn(this.source(), model, turn, { question, originalQuestion, replies }, this.restoreLimit)
        this.chat = saved.cursor
        if (saved.restored) this.agent.state.messages = [previous[0]!, ...saved.restored]
      }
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
      checkOutcome(run)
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
