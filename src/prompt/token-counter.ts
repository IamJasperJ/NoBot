import type { Api, Model } from '@earendil-works/pi-ai'
import { DomainError } from '../i18n/index.ts'
import type { CompletionCounter } from './encoding.ts'
import { finish, type Steps } from './work.ts'

/** Count one plain-text fragment locally. Registration never passes a model object or credentials. */
export type TokenCounter = (text: string) => number

type Registration = { count: TokenCounter; remove: () => void }

/** A store owns its counters. Exact model registrations override provider-wide defaults. */
export class TokenCounters {
  private readonly entries = new Map<string, Registration>()

  register(model: string, count: TokenCounter, { signal }: { signal?: AbortSignal } = {}) {
    if (signal?.aborted) return () => {}
    if (typeof count !== 'function' || !/^[a-z0-9_-]+\/(?:\*|[^*\s]+)$/i.test(model) || this.entries.has(model))
      throw new DomainError('INVALID_TOKEN_COUNTER')

    const remove = () => {
      if (this.entries.get(model)?.remove !== remove) return
      this.entries.delete(model)
      signal?.removeEventListener('abort', remove)
    }
    this.entries.set(model, { count, remove })
    signal?.addEventListener('abort', remove, { once: true })
    return remove
  }

  resolve(model: Pick<Model<Api>, 'provider' | 'id'>): TokenCounter | undefined {
    if (!this.entries.size) return
    const { provider, id } = model
    return (this.entries.get(`${provider}/${id}`) ?? this.entries.get(`${provider}/*`))?.count
  }

  clear() {
    for (const entry of this.entries.values()) entry.remove()
  }
}

// A meter lives for one speaker only. Reuse text counts during trimming, placement and tool rounds.
// Avoid retaining an entire large prompt just to save a small number of repeated calls.
export class TokenMeter {
  readonly #count: TokenCounter | CompletionCounter
  readonly #cache = new Map<string, number>()
  #characters = 0
  #failed = false
  #measured = false

  #segmented = false
  readonly chatCompletion: boolean
  readonly encoding?: string
  constructor(counter: TokenCounter | CompletionCounter, chatCompletion = false) {
    this.chatCompletion = chatCompletion
    this.#count = counter
    if (typeof counter !== 'function') this.encoding = counter.encoding
  }

  get source(): 'local' | 'mixed' | 'estimate' {
    if (!this.#measured) return 'estimate'
    return this.#failed || this.#segmented ? 'mixed' : 'local'
  }

  // Only local counters may see a batch. Registered counters observe exactly
  // the same ordered fragments as the final allocator.
  *prefetch(texts: string[]) {
    if (typeof this.#count === 'function') return
    const pending = [...new Set(texts.filter((text) => text && !this.#cache.has(text)))]
    if (!pending.length) return
    const results = yield* this.#count.measureMany(pending)
    for (const [i, result] of results.entries()) {
      this.#segmented ||= result.segmented
      this.remember(pending[i]!, result.tokens)
    }
  }

  // Treat a deliberately split tokenizer run as a mixed measurement, just like
  // the worker does for pathological stretches of punctuation or whitespace.
  markSegmented() {
    this.#segmented = true
  }

  // Undefined tells the caller to use the UTF-8 estimator. Stop calling a failing counter for this speaker.
  measure(text: string) {
    return finish(this.count(text))
  }

  *count(text: string): Steps<number | undefined> {
    if (!text) return 0
    const cached = this.#cache.get(text)
    if (cached !== undefined) return cached
    if (this.#failed) return
    if (typeof this.#count !== 'function') {
      const result = yield* this.#count.measure(text)
      this.#segmented ||= result.segmented
      return this.remember(text, result.tokens)
    }
    try {
      const count = this.#count
      const value: unknown = count(text)
      if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) {
        return this.remember(text, value)
      }
      if (value && typeof value === 'object' && 'then' in value) void Promise.resolve(value).catch(() => {})
    } catch {
      // Do not log or propagate third-party errors that may include prompt text.
    }
    this.#failed = true
    return undefined
  }

  private remember(text: string, value: number) {
    this.#measured = true
    if (this.#cache.size < 2048 && this.#characters + text.length <= 262144) {
      this.#cache.set(text, value)
      this.#characters += text.length
    }
    return value
  }
}
