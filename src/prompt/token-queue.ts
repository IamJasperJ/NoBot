import { Worker } from 'node:worker_threads'
import { DomainError } from '../i18n/index.ts'
import type { Count, Encoding, TokenRequest } from './tokenize.ts'

type Task = { request: TokenRequest; result: PromiseWithResolvers<Count> }
const queues = new Map<Encoding, TokenQueue>()

// At most one worker per encoding, shared across workspaces. A turn submits only
// its next fragment, so long histories cannot monopolize the queue.
export function tokenizer(encoding: Encoding) {
  let queue = queues.get(encoding)
  if (!queue) {
    queue = new TokenQueue(encoding)
    queues.set(encoding, queue)
  }
  return queue
}

class TokenQueue {
  private readonly encoding: Encoding
  private readonly worker: Worker
  private current?: Task
  private readonly waiting = new Set<Task>()
  private timer?: NodeJS.Timeout

  constructor(encoding: Encoding) {
    this.encoding = encoding
    const worker = new Worker(new URL('./token-worker.ts', import.meta.url), {
      workerData: encoding,
      execArgv: [],
      env: {},
    })
    this.worker = worker
    worker.on('message', (count: Count) => {
      this.current?.result.resolve(count)
      this.current = undefined
      this.dispatch()
    })
    const close = () => {
      if (queues.get(encoding) !== this) return
      queues.delete(encoding)
      clearTimeout(this.timer)
      const error = new DomainError('TOKENIZATION_FAILED')
      this.current?.result.reject(error)
      for (const task of this.waiting) task.result.reject(error)
      this.waiting.clear()
      this.current = undefined
    }
    worker.once('error', close)
    worker.once('exit', close)
    this.dispatch()
  }

  submit(request: TokenRequest, signal: AbortSignal) {
    signal.throwIfAborted()
    if (this.waiting.size >= 128) throw new DomainError('TOKENIZATION_BUSY')
    const task = { request, result: Promise.withResolvers<Count>() }
    const cancel = () => {
      this.waiting.delete(task)
      task.result.reject(signal.reason)
    }
    signal.addEventListener('abort', cancel, { once: true })
    this.waiting.add(task)
    if (!this.current) this.dispatch()
    return task.result.promise.finally(() => signal.removeEventListener('abort', cancel))
  }

  private dispatch() {
    clearTimeout(this.timer)
    const next = this.waiting.values().next().value
    if (!next) {
      this.worker.unref()
      this.timer = setTimeout(() => {
        queues.delete(this.encoding)
        void this.worker.terminate()
      }, 300_000).unref()
      return
    }
    this.waiting.delete(next)
    this.current = next
    this.worker.ref()
    // A failed encoder must not keep every subsequent request for this model queued.
    this.timer = setTimeout(() => void this.worker.terminate(), 60_000).unref()
    this.worker.postMessage(next.request)
  }
}
