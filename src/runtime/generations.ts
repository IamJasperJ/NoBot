import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import type { DraftRequest } from '../../shared/drafts.ts'
import {
  type Draft,
  describeOperation,
  type GenerationContext,
  isBusy,
  type Operation,
  type Progress,
  type Update,
} from '../../shared/generation.ts'
import type { ChatCursor, ChatStore } from '../chats/store.ts'
import type { HookFlow } from '../hooks/flow.ts'
import { Conflict, type Translator } from '../i18n/index.ts'
import { isDraft } from '../play/plan.ts'
import type { PromptReport } from '../prompt/compile.ts'
import { defaultModel } from '../providers/models.ts'
import { Activities } from './activity.ts'
import { diagnosticModel, failureMessage } from './diagnostics.ts'
import { logFailure } from './log.ts'
import { GenerationQuality } from './quality.ts'
import { ChatSession } from './session.ts'

export type { Draft, Operation, Progress, Update }
export { isBusy }

type Subscriber = (event: Update) => void

// Generation runs on the server. Reconnecting clients resume from a snapshot without replaying tokens.
export class Generation {
  private readonly origin: ChatCursor
  private committed?: ChatCursor
  readonly reports: PromptReport[] = []
  readonly state: Progress
  readonly finished: Promise<void>
  private cancel = new AbortController()
  private session?: ChatSession
  private readonly startedAt = performance.now()
  private clipped = false
  private subscribers = new Set<Subscriber>()

  get truncated() {
    return this.clipped
  }

  constructor(
    store: ChatStore,
    chat: ChatCursor,
    operation: Operation,
    t: Translator,
    quality: GenerationQuality,
    browser?: GenerationContext,
    expectedModel?: string,
  ) {
    const model = store.options(chat).model || store.preferences.read().model || defaultModel
    if (expectedModel !== undefined && expectedModel !== model) throw new Conflict('RETRY_MODEL_CHANGED')
    this.origin = { ...chat }
    this.state = {
      id: randomUUID(),
      worldId: chat.worldId,
      chatId: chat.id,
      model,
      operation: describeOperation(operation),
      phase: 'writing',
      drafts: [],
      saved: false,
    }
    // Register the job before any hook can start or cancel another run for the same chat.
    const flow = store.hooks.snapshot()
    this.finished = Promise.resolve().then(() => this.run(store, chat, operation, t, flow, quality, browser))
  }

  // Only a completed job can authorize a short read. A different branch, an intervening
  // edit, or a job with several commits requires a fresh visible page.
  changes(cursor: ChatCursor) {
    const { operation, drafts, saved, phase } = this.state
    const after = this.committed
    if (!saved || phase !== 'completed' || !after || !drafts.length || operation.type === 'auto') return
    if (
      after.id !== cursor.id ||
      after.worldId !== cursor.worldId ||
      after.leaf !== cursor.leaf ||
      after.revision !== cursor.revision
    )
      return
    if (operation.type === 'retry' && operation.id !== this.origin.leaf) return
    return {
      replace: operation.type === 'continue' || operation.type === 'retry',
      count: drafts.length + Number(operation.type === 'ask'),
      revision: this.origin.revision,
      leaf: this.origin.leaf,
    }
  }

  stop() {
    this.cancel.abort()
    this.session?.stop()
  }

  subscribe(listener: Subscriber) {
    if (isBusy(this.state)) this.subscribers.add(listener)
    listener({ type: 'snapshot', value: this.state })
    return () => this.subscribers.delete(listener)
  }

  private broadcast(event: Update = { type: 'snapshot', value: this.state }) {
    for (const listener of this.subscribers) listener(event)
  }

  private watch(session: ChatSession) {
    let draft: Draft | undefined
    const offPrompt = session.onPrompt((report) => this.reports.push(report))
    const offSpeaker = session.onSpeaker(({ id, name }) => {
      draft = { speakerId: id, name, text: '' }
      this.state.drafts.push(draft)
      this.broadcast()
    })
    const offText = session.onText((text) => {
      if (!draft) return
      draft.text += text
      this.broadcast({ type: 'text', value: text })
    })
    const offReply = session.onReply((text) => {
      if (!draft || draft.text === text) return
      draft.text = text
      this.broadcast()
    })
    const offTool = session.agent.subscribe((event) => {
      if (event.type === 'message_end' && event.message.role === 'assistant' && event.message.stopReason === 'length')
        this.clipped = true
      if (!draft) return
      if (event.type === 'tool_execution_start') {
        draft.tool = event.toolName
        draft.text = ''
        this.broadcast()
      }
      if (event.type === 'tool_execution_end') {
        draft.tool = undefined
        this.broadcast()
      }
    })
    return () => {
      offPrompt()
      offSpeaker()
      offText()
      offReply()
      offTool()
    }
  }

  private async run(
    store: ChatStore,
    chat: ChatCursor,
    op: Operation,
    t: Translator,
    flow: HookFlow,
    quality: GenerationQuality,
    browser?: GenerationContext,
  ) {
    const state = this.state
    let unwatch: (() => void) | undefined
    try {
      this.cancel.signal.throwIfAborted()
      const session = new ChatSession(store, chat, store.preferences.read().historyLimit, 'visible', browser)
      this.session = session
      unwatch = this.watch(session)
      if (op.type === 'auto') {
        state.completedReplies = 0
        // Each step commits independently. A cancelled sequence retains its completed replies.
        for (let i = 0; i < op.count; i++) {
          if (i > 0 && op.delaySeconds) await delay(op.delaySeconds * 1000, undefined, { signal: this.cancel.signal })
          this.cancel.signal.throwIfAborted()
          await session.generate(state.model, { type: 'auto', count: 1 }, state.id, flow)
          state.saved = true
          state.completedReplies++
          if (i + 1 < op.count) browser?.afterCommit?.(session.currentChat!.revision)
          this.broadcast()
        }
      } else await session.generate(state.model, op, state.id, flow)
      state.saved = !isDraft(op)
      if (state.saved) this.committed = session.currentChat
      const target = session.status?.swipeTarget
      if (target) state.swipeTarget = target
      state.phase = 'completed'
    } catch (error) {
      // Reconnects may only replay drafts for auto-replies already committed before the failure.
      state.drafts.splice(state.completedReplies ?? 0)
      state.phase = this.cancel.signal.aborted ? 'cancelled' : 'failed'
      if (state.phase === 'failed') {
        const metrics = {
          ...(this.session?.trace.snapshot() ?? { stage: 'setup' as const }),
          model: diagnosticModel(state.model, store.catalog.redactKeys),
          elapsedMs: Math.round(performance.now() - this.startedAt),
        }
        const code = logFailure({ event: 'generation.failed', runId: state.id, operation: op.type, ...metrics }, error)
        state.diagnostic = { ...metrics, code }
        state.error = failureMessage(error, state.diagnostic, t, store.catalog.redactKeys, this.reports.at(-1))
      }
    } finally {
      unwatch?.()
      this.session = undefined
      quality.record(state, this.reports, performance.now() - this.startedAt, this.clipped)
      this.broadcast()
      this.subscribers.clear()
    }
  }
}

export class Generations {
  readonly activity = new Activities()
  readonly quality = new GenerationQuality()
  private store: ChatStore
  private jobs = new Map<string, Generation>()
  private active = new Map<number, Generation>()
  private timers = new Map<string, NodeJS.Timeout>()

  private readonly t: Translator
  constructor(store: ChatStore, t: Translator) {
    this.store = store
    this.t = t
  }

  current(chat: ChatCursor) {
    const run = this.active.get(chat.id)
    return run && this.jobs.has(run.state.id) ? run.state : undefined
  }

  // The tool-end snapshot publishes the increment. Reconnects see the latest revision too.
  imageQueued(chat: ChatCursor) {
    const state = this.current(chat)
    if (state?.phase === 'writing') state.imageRevision = (state.imageRevision ?? 0) + 1
  }

  assertIdle(chat: ChatCursor) {
    if (this.active.has(chat.id)) throw new Conflict('CHAT_BUSY')
    if (this.store.files.removing(chat)) throw new Conflict('HISTORY_WRITE_BUSY')
  }

  private acquire(
    chat: ChatCursor,
    operation: Operation,
    browser?: GenerationContext,
    expectedModel?: string,
    draft?: { plugin?: string },
  ) {
    this.assertIdle(chat)
    const run = new Generation(this.store, chat, operation, this.t, this.quality, browser, expectedModel)
    this.active.set(chat.id, run)
    const finish = this.activity.start(chat, run.state.id, draft ? 'draft' : 'reply', () => run.stop(), draft?.plugin)
    void run.finished.then(() => {
      this.active.delete(chat.id)
      finish()
    })
    return run
  }

  // Request-bound drafts share the chat lock but never enter the resumable job registry.
  async requestDraft(chat: ChatCursor, request: DraftRequest, signal: AbortSignal, plugin?: string) {
    signal.throwIfAborted()
    const run = this.acquire(chat, { type: 'quiet', request }, undefined, undefined, { plugin })
    const stop = () => run.stop()
    signal.addEventListener('abort', stop, { once: true })
    try {
      await run.finished
      return { ...run.state, truncated: run.truncated, usage: run.reports.at(-1)?.usage }
    } finally {
      signal.removeEventListener('abort', stop)
    }
  }

  start(chat: ChatCursor, operation: Operation, browser?: GenerationContext, expectedModel?: string) {
    const run = this.acquire(chat, operation, browser, expectedModel)
    this.jobs.set(run.state.id, run)
    void run.finished.then(() => {
      this.timers.set(run.state.id, setTimeout(() => this.forget(run.state.id), 120_000).unref())
    })
    return run
  }

  find(chat: ChatCursor, id: string) {
    const job = this.jobs.get(id)
    if (!job || job.state.chatId !== chat.id || job.state.worldId !== chat.worldId) return
    return job
  }

  forgetChat(chat: ChatCursor) {
    this.activity.cancelChat(chat.id)
    for (const [id, job] of this.jobs) if (job.state.chatId === chat.id) this.forget(id)
  }

  private forget(id: string) {
    clearTimeout(this.timers.get(id))
    this.timers.delete(id)
    this.jobs.delete(id)
  }

  // Wait only for jobs holding the previous hook snapshot. New jobs use the replacement.
  pendingRuns() {
    return Array.from(this.active.values(), (job) => job.finished)
  }

  async close() {
    for (const job of this.active.values()) job.stop()
    await Promise.all(this.pendingRuns())
    for (const id of this.jobs.keys()) this.forget(id)
  }
}
