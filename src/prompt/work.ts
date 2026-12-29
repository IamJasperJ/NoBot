import { setImmediate as yieldToServer } from 'node:timers/promises'
import { tokenizer } from './token-queue.ts'
import { type Count, type Encoding, type TokenRequest, tokenize } from './tokenize.ts'

// Both entry points drive the same generator. Yield an encoding to start its worker,
// a fragment to count it, or nothing to let other requests run between batches.
// Never suspend across a write transaction or a live SQLite iterator.
export type Steps<T> = Generator<TokenRequest | Encoding | undefined, T, Count>
export type Result<T> = T extends Steps<infer R> ? R : never

export function finish<T>(steps: Steps<T>): T {
  let step = steps.next()
  while (!step.done) step = typeof step.value === 'object' ? steps.next(tokenize(step.value)) : steps.next()
  return step.value
}

export async function runSteps<T>(steps: Steps<T>, signal: AbortSignal, check?: () => void): Promise<T> {
  signal.throwIfAborted()
  check?.()
  let start = performance.now()
  let step = steps.next()
  while (!step.done) {
    const request = step.value
    let result: Count | undefined
    if (typeof request === 'string') tokenizer(request)
    if (typeof request === 'object') result = await tokenizer(request.encoding).submit(request, signal)
    if (performance.now() - start >= 4) {
      // The worker reply already crossed the event loop.
      if (!result) await yieldToServer(undefined, { signal })
      check?.()
      start = performance.now()
    }
    signal.throwIfAborted()
    step = result ? steps.next(result) : steps.next()
  }
  check?.()
  return step.value
}
