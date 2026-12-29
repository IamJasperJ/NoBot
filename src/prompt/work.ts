import { setImmediate as yieldToServer } from 'node:timers/promises'

// The SDK and HTTP server consume the same plan. A step either yields control
// or requests a typed computation. Never suspend with a live SQLite iterator.
type Work = { local: () => void; dispatch: (signal: AbortSignal) => Promise<void> | void }
export type Steps<T> = Generator<Work | undefined, T, void>
export type Result<T> = T extends Steps<infer R> ? R : never

export function* compute<T>(local: () => T, dispatch: (signal: AbortSignal) => Promise<T>): Steps<T> {
  let result: T
  yield {
    local() {
      result = local()
    },
    async dispatch(signal) {
      result = await dispatch(signal)
    },
  }
  return result!
}

export function finish<T>(steps: Steps<T>): T {
  let step = steps.next()
  while (!step.done) {
    try {
      step.value?.local()
    } catch (error) {
      step = steps.throw(error)
      continue
    }
    step = steps.next()
  }
  return step.value
}

export async function runSteps<T>(steps: Steps<T>, signal: AbortSignal, check?: () => void): Promise<T> {
  signal.throwIfAborted()
  check?.()
  let start = performance.now()
  let step = steps.next()
  while (!step.done) {
    let pending: Promise<void> | void
    try {
      pending = step.value?.dispatch(signal)
      if (pending) await pending
    } catch (error) {
      signal.throwIfAborted()
      step = steps.throw(error)
      continue
    }
    if (performance.now() - start >= 4) {
      if (!pending) await yieldToServer(undefined, { signal })
      check?.()
      start = performance.now()
    }
    signal.throwIfAborted()
    step = steps.next()
  }
  check?.()
  return step.value
}
