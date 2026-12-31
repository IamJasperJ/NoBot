import { randomUUID } from 'node:crypto'
import { Worker } from 'node:worker_threads'
import { maxBackupBytes, type TavernKind, type TavernReport } from '../../../shared/tavern-import.ts'
import { Conflict, DomainError } from '../../i18n/index.ts'
import { type Selection, selectItems } from './context.ts'
import type { ImportJob, ImportResult } from './worker.ts'

const ttl = 10 * 60_000
const maxRetained = 256 * 1024 * 1024
let retained = 0
let running = 0

type Batch = { ticket: string; bytes: ArrayBuffer; size: number; report?: TavernReport; timer?: NodeJS.Timeout }

// Transfer ownership in both directions so large ZIPs never get structured-cloned.
// Workers own no HTTP sessions, credentials, remote downloaders or running plugins.
async function processBatch(file: string, batch: Batch, signal: AbortSignal, selection?: Selection) {
  const cancel = new Int32Array(new SharedArrayBuffer(4))
  const pending = AbortSignal.any([signal, AbortSignal.timeout(120_000)])
  const stop = () => Atomics.store(cancel, 0, 1)
  if (pending.aborted) throw new DomainError('REQUEST_CANCELLED')
  const job: ImportJob = { file, bytes: batch.bytes, cancel, selection }
  const worker = new Worker(new URL('./worker.ts', import.meta.url), {
    workerData: job,
    transferList: [batch.bytes],
    env: {},
    execArgv: [],
    resourceLimits: { maxOldGenerationSizeMb: 384 },
  })
  pending.addEventListener('abort', stop, { once: true })
  try {
    const result = await new Promise<ImportResult>((resolve, reject) => {
      worker.once('message', resolve)
      const failed = () => reject(new DomainError('BACKUP_FAILED'))
      worker.once('error', failed)
      worker.once('exit', failed)
    })
    batch.bytes = result.bytes
    if ('code' in result) throw result.conflict ? new Conflict(result.code) : new DomainError(result.code)
    return { ticket: batch.ticket, ...result.report }
  } finally {
    pending.removeEventListener('abort', stop)
  }
}

// Reserve capacity before the first read. Chunked requests may omit Content-Length.
// Keep a single transferable buffer even when an upstream proxy re-chunks a large upload.
async function upload(request: Request, limit: number) {
  if (!request.body) throw new DomainError('BACKUP_EMPTY')
  const buffer = new ArrayBuffer(0, { maxByteLength: limit })
  let size = 0
  for await (const chunk of request.body) {
    const next = size + chunk.byteLength
    if (next > limit) throw new DomainError('BACKUP_LIMIT')
    if (next > buffer.byteLength) buffer.resize(Math.min(limit, Math.max(buffer.byteLength * 2, 65536, next)))
    new Uint8Array(buffer, size, chunk.byteLength).set(chunk)
    size = next
  }
  return buffer.transferToFixedLength(size)
}

// One private, expiring preview per account. Cap worker and archive memory across all accounts.
export function tavernImports(file: string | null) {
  let batch: Batch | undefined
  let busy = false
  function discard(ticket?: string) {
    if (!batch || (ticket && ticket !== batch.ticket)) return
    clearTimeout(batch.timer)
    retained -= batch.size
    batch = undefined
  }
  async function exclusive<T>(operation: (file: string) => Promise<T>) {
    if (!file) throw new DomainError('BACKUP_FAILED')
    if (busy || running >= 2) throw new Conflict('BACKUP_BUSY')
    busy = true
    running++
    try {
      return await operation(file)
    } finally {
      busy = false
      running--
    }
  }
  return {
    preview(request: Request) {
      return exclusive(async (file) => {
        const limit = Number(request.headers.get('content-length') ?? maxBackupBytes)
        if (!Number.isSafeInteger(limit) || limit < 0 || limit > maxBackupBytes) throw new DomainError('BACKUP_LIMIT')
        discard()
        if (limit + retained > maxRetained) throw new Conflict('BACKUP_BUSY')
        retained += limit
        let bytes: ArrayBuffer
        try {
          bytes = await upload(request, limit)
        } finally {
          retained -= limit
        }
        const entry: Batch = { ticket: randomUUID(), bytes, size: bytes.byteLength }
        retained += entry.size
        batch = entry
        try {
          const report = await processBatch(file, entry, request.signal)
          if (request.signal.aborted) throw new DomainError('REQUEST_CANCELLED')
          entry.report = report
          entry.timer = setTimeout(() => discard(entry.ticket), ttl).unref()
          return report
        } catch (error) {
          discard()
          throw error
        }
      })
    },
    commit(ticket: string, kinds: TavernKind[], signal: AbortSignal) {
      return exclusive(async (file) => {
        if (!batch?.report || batch.ticket !== ticket) throw new DomainError('BACKUP_EXPIRED')
        const entry = batch
        const selection = selectItems(batch.report, kinds)
        clearTimeout(entry.timer)
        try {
          const result = await processBatch(file, entry, signal, selection)
          discard()
          return result
        } catch (error) {
          if (!entry.bytes.byteLength || (error instanceof DomainError && error.code === 'BACKUP_EXPIRED')) discard()
          else entry.timer = setTimeout(() => discard(ticket), ttl).unref()
          throw error
        }
      })
    },
    cancel(ticket: string) {
      if (!busy) discard(ticket)
    },
    close: () => discard(),
  }
}
