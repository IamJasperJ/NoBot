import { Worker } from 'node:worker_threads'
import type { ErrorCode } from '../i18n/en.ts'
import { DomainError } from '../i18n/index.ts'

type Task<I, O> = { input: I; result: PromiseWithResolvers<O> }
type Options = { url: URL; data?: string; failed: ErrorCode; busy: ErrorCode; timeout: number }

// One bounded FIFO per CPU service. A cancelled in-flight reply still belongs to
// its original slot until the worker responds. Queued tasks are removed immediately.
export class WorkerQueue<I, O> {
  private readonly options: Options
  private worker?: Worker
  private current?: Task<I, O>
  private readonly waiting = new Set<Task<I, O>>()
  private timer?: NodeJS.Timeout

  constructor(options: Options) {
    this.options = options
  }

  warm() {
    if (this.worker) return
    const worker = new Worker(this.options.url, { workerData: this.options.data, execArgv: [], env: {} })
    this.worker = worker
    worker.on('message', (output: O) => {
      if (worker !== this.worker) return
      this.current?.result.resolve(output)
      this.current = undefined
      this.dispatch(worker)
    })
    const close = () => {
      if (this.worker !== worker) return
      this.worker = undefined
      clearTimeout(this.timer)
      const error = new DomainError(this.options.failed)
      this.current?.result.reject(error)
      for (const task of this.waiting) task.result.reject(error)
      this.waiting.clear()
      this.current = undefined
    }
    worker.once('error', close)
    worker.once('exit', close)
    this.dispatch(worker)
  }

  submit(input: I, signal: AbortSignal) {
    signal.throwIfAborted()
    if (this.waiting.size >= 128) throw new DomainError(this.options.busy)
    this.warm()
    const task = { input, result: Promise.withResolvers<O>() }
    const cancel = () => {
      this.waiting.delete(task)
      task.result.reject(signal.reason)
    }
    signal.addEventListener('abort', cancel, { once: true })
    this.waiting.add(task)
    if (!this.current) this.dispatch(this.worker!)
    return task.result.promise.finally(() => signal.removeEventListener('abort', cancel))
  }

  private dispatch(worker: Worker) {
    clearTimeout(this.timer)
    const next = this.waiting.values().next().value
    if (!next) {
      worker.unref()
      this.timer = setTimeout(() => {
        this.worker = undefined
        void worker.terminate()
      }, 300_000).unref()
      return
    }
    this.waiting.delete(next)
    this.current = next
    worker.ref()
    this.timer = setTimeout(() => void worker.terminate(), this.options.timeout).unref()
    try {
      worker.postMessage(next.input)
    } catch {
      next.result.reject(new DomainError(this.options.failed))
      this.current = undefined
      this.dispatch(worker)
    }
  }
}
