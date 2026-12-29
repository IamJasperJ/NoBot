import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { type PromptAnswer, type PromptFilter, type PromptStage, promptAnswer } from '../../shared/prompt-channel.ts'
import { DomainError } from '../i18n/index.ts'

const reply = z.strictObject({ id: z.string().uuid(), value: promptAnswer.nullable() })
type Frame = { id: string; revision: number; value: PromptStage }
export type Delivery = Frame | { waiting: true } | { done: true }
type Pending = { frame: Frame; sent: boolean; answer: PromiseWithResolvers<PromptAnswer> }
const timeoutMs = 15_000

// A single consumer and a single outstanding frame, independent of the public job stream.
// The browser can arrive before compilation or after the next speaker has started.
export class PromptChannel {
  readonly id = randomUUID()
  readonly token: string
  readonly origin: number
  private revision: number
  private readonly check: (revision: number) => void
  private readonly release: () => void
  private expiry?: NodeJS.Timeout
  private claimed = false
  private remaining = 0
  private awaitingCommit = false
  private closed = false
  private pending?: Pending
  private reader?: PromiseWithResolvers<Delivery>

  constructor(
    token: string,
    revision: number,
    grant: AbortSignal,
    check: (revision: number) => void,
    remove: () => void,
  ) {
    this.token = token
    this.origin = this.revision = revision
    this.check = check
    const cancel = () => this.close()
    grant.addEventListener('abort', cancel, { once: true })
    this.release = () => {
      grant.removeEventListener('abort', cancel)
      remove()
    }
    this.arm(timeoutMs)
  }

  private arm(ms: number) {
    clearTimeout(this.expiry)
    this.expiry = setTimeout(() => this.close(new DomainError('PLUGIN_PROMPT_TIMEOUT')), ms).unref()
  }

  private validate() {
    if (this.closed) throw new DomainError('PLUGIN_ACCESS_DENIED')
    try {
      this.check(this.revision)
    } catch (error) {
      this.close()
      throw error
    }
  }

  claim(steps: number) {
    if (this.claimed) throw new DomainError('PLUGIN_ACCESS_DENIED')
    this.validate()
    this.claimed = true
    this.remaining = steps
    return this.filter
  }

  get preparing() {
    return this.claimed && !this.closed
  }

  // Only the owning job can advance the channel to its own committed revision.
  readonly afterCommit = (revision: number) => {
    if (!this.awaitingCommit || revision <= this.revision) this.fail()
    this.revision = revision
    this.awaitingCommit = false
    this.validate()
  }

  readonly filter: PromptFilter = async (value, signal) => {
    this.validate()
    if (!this.claimed || this.awaitingCommit || this.pending || signal.aborted) this.fail()
    const answer = Promise.withResolvers<PromptAnswer>()
    this.pending = { frame: { id: randomUUID(), revision: this.revision, value }, sent: false, answer }
    this.arm(timeoutMs)
    const cancel = () => this.close()
    signal.addEventListener('abort', cancel, { once: true })
    try {
      this.deliver()
      const response = await answer.promise
      this.validate()
      if (value.stage === 'prompt' && value.final) {
        this.remaining--
        if (!this.remaining) this.close()
        else this.awaitingCommit = true
      }
      return response
    } finally {
      signal.removeEventListener('abort', cancel)
    }
  }

  private deliver() {
    if (!this.reader || !this.pending || this.pending.sent) return
    this.pending.sent = true
    this.reader.resolve(this.pending.frame)
  }

  // A reply also opens the next read, so no follow-up is missed between two stages.
  async poll(input: unknown, signal: AbortSignal): Promise<Delivery> {
    this.validate()
    if (signal.aborted || this.reader) this.fail()
    if (input !== undefined || this.pending?.sent) {
      const parsed = reply.safeParse(input)
      if (!this.pending?.sent || !parsed.success || parsed.data.id !== this.pending.frame.id) this.fail()
      const { value } = parsed.data
      if (value === null) {
        this.close()
        return { done: true }
      }
      if (value.stage !== this.pending.frame.value.stage) this.fail()
      this.pending.answer.resolve(value)
      this.pending = undefined
    }
    // Heartbeats prolong an attached channel, never a delivery or an unused ticket.
    if (this.claimed && !this.pending) this.arm(timeoutMs * 2)
    const reader = Promise.withResolvers<Delivery>()
    this.reader = reader
    const cancel = () => this.close()
    signal.addEventListener('abort', cancel, { once: true })
    const heartbeat = setTimeout(() => reader.resolve({ waiting: true }), timeoutMs).unref()
    try {
      this.deliver()
      return await reader.promise
    } finally {
      signal.removeEventListener('abort', cancel)
      clearTimeout(heartbeat)
      this.reader = undefined
    }
  }

  private fail(): never {
    this.close()
    throw new DomainError('PLUGIN_PROMPT_FAILED')
  }

  close(error = new DomainError('PLUGIN_PROMPT_FAILED')) {
    if (this.closed) return
    this.closed = true
    clearTimeout(this.expiry)
    this.release()
    this.pending?.answer.reject(error)
    this.pending = undefined
    this.reader?.resolve({ done: true })
  }
}
