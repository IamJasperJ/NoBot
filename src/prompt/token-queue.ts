import { WorkerQueue } from '../runtime/worker-queue.ts'
import type { Count, Encoding, TokenRequest } from './tokenize.ts'

const queues = new Map<Encoding, WorkerQueue<TokenRequest[], Count[]>>()

export function tokenizer(encoding: Encoding) {
  let queue = queues.get(encoding)
  if (!queue) {
    queue = new WorkerQueue<TokenRequest[], Count[]>({
      url: new URL('./token-worker.ts', import.meta.url),
      data: encoding,
      timeout: 60_000,
      failed: 'TOKENIZATION_FAILED',
      busy: 'TOKENIZATION_BUSY',
    })
    queues.set(encoding, queue)
  }
  return queue
}
