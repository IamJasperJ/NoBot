// Bound the wait even when a plugin ignores cancellation. Only trusted plugins may run synchronous code.
export async function pluginTask<T>(
  parent: AbortSignal,
  timeout: number,
  run: (signal: AbortSignal) => T | Promise<T>,
): Promise<T> {
  const signal = AbortSignal.any([parent, AbortSignal.timeout(timeout)])
  signal.throwIfAborted()
  let cancel!: () => void
  const stopped = new Promise<never>((_, reject) => {
    cancel = () => reject(signal.reason)
    signal.addEventListener('abort', cancel, { once: true })
  })
  try {
    const task = Promise.resolve().then(() => {
      signal.throwIfAborted()
      return run(signal)
    })
    const result = await Promise.race([task, stopped])
    signal.throwIfAborted()
    return result
  } finally {
    signal.removeEventListener('abort', cancel)
  }
}
