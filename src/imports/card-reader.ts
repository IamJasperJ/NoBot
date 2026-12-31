import { Worker } from 'node:worker_threads'
import { isArchive } from '../characters/archive.ts'
import { cardSource } from '../characters/cards.ts'
import { png } from '../characters/media.ts'
import type { ErrorCode } from '../i18n/en.ts'
import { DomainError } from '../i18n/index.ts'

export function decodeCard(bytes: Buffer, index?: number) {
  const source = cardSource(bytes)
  if (index === undefined && source.count > 1) return { variants: source.summaries() }
  return source.read(index ?? 0)
}

type Decoded = ReturnType<typeof decodeCard>
type JobResult = Decoded | { code: ErrorCode }

// Bound background decoders independently of the active chats. Workers have no access to server secrets via env.
export async function readCard(bytes: Buffer, index: number | undefined, signal: AbortSignal) {
  if (
    bytes.length < 64 * 1024 &&
    !isArchive(bytes) &&
    !(bytes.subarray(0, 8).equals(png) && (bytes.includes('iTXt') || bytes.includes('zTXt')))
  )
    return decodeCard(bytes, index)
  const worker = new Worker(new URL('./card-worker.ts', import.meta.url), {
    workerData: { bytes, index },
    execArgv: [],
    env: {},
    resourceLimits: { maxOldGenerationSizeMb: 192 },
  })
  const timeout = AbortSignal.timeout(15000)
  const pending = AbortSignal.any([timeout, signal])
  return new Promise<Decoded>((resolve, reject) => {
    const fail = () => reject(new DomainError('CARD_READ_FAILED'))
    const stop = () => {
      reject(new DomainError(signal.aborted ? 'REQUEST_CANCELLED' : 'CARD_DECODE_LIMIT'))
      void worker.terminate()
    }
    worker.once('message', (result: JobResult) => {
      if ('code' in result) reject(new DomainError(result.code))
      else resolve(result)
    })
    worker.once('error', fail)
    worker.once('exit', () => {
      pending.removeEventListener('abort', stop)
      fail()
    })
    if (pending.aborted) stop()
    else pending.addEventListener('abort', stop, { once: true })
  })
}
