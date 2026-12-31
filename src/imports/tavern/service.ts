import { Worker } from 'node:worker_threads'
import {
  maxBackupBytes,
  type TavernKind,
  type TavernProgress,
  type TavernReport,
} from '../../../shared/tavern-import.ts'
import { Conflict, DomainError } from '../../i18n/index.ts'
import { selectItems } from './context.ts'
import { type BackupUpload, createUpload } from './upload.ts'
import type { ImportJob, ImportResult } from './worker.ts'

type Progress = (value: TavernProgress) => void
const ttl = 10 * 60_000
let running = 0

// A worker reads the sealed file by descriptor. Never accept a filesystem path
// from the client or pass a whole archive through structured clone.
async function processBatch(job: ImportJob, signal: AbortSignal, progress?: Progress) {
  const pending = AbortSignal.any([signal, AbortSignal.timeout(10 * 60_000)])
  if (pending.aborted) throw new DomainError('REQUEST_CANCELLED')
  const stop = () => Atomics.store(job.cancel, 0, 1)
  const worker = new Worker(new URL('./worker.ts', import.meta.url), {
    workerData: job,
    env: {},
    execArgv: [],
    resourceLimits: { maxOldGenerationSizeMb: 384 },
  })
  pending.addEventListener('abort', stop, { once: true })
  try {
    return await new Promise<Omit<TavernReport, 'ticket'>>((resolve, reject) => {
      worker.on('message', (result: ImportResult) => {
        if ('progress' in result) progress?.(result.progress)
        else if ('code' in result) reject(result.conflict ? new Conflict(result.code) : new DomainError(result.code))
        else resolve(result.report)
      })
      const failed = () => reject(new DomainError('BACKUP_FAILED'))
      worker.once('error', failed)
      worker.once('exit', failed)
    })
  } finally {
    pending.removeEventListener('abort', stop)
  }
}

type Batch = { upload: BackupUpload; lifetime: AbortController; report?: TavernReport }

// The upload and its preview form one account-scoped lease. Only one operation
// can use it at a time. There is no running worker between HTTP requests.
export function tavernImports(file: string | null) {
  let current: Batch | undefined
  let timer: NodeJS.Timeout | undefined
  let busy = false
  async function discard() {
    clearTimeout(timer)
    const entry = current
    current = undefined
    await entry?.upload.close()
  }
  function lookup(ticket: string) {
    if (!current || current.upload.ticket !== ticket) throw new DomainError('BACKUP_EXPIRED')
    return current
  }
  async function exclusive<T>(operation: (db: string) => Promise<T>) {
    if (!file) throw new DomainError('BACKUP_FAILED')
    if (busy || running >= 2) throw new Conflict('BACKUP_BUSY')
    busy = true
    running++
    clearTimeout(timer)
    try {
      return await operation(file)
    } catch (error) {
      if (error instanceof Conflict && error.code === 'BACKUP_EXPIRED') await discard()
      if (error instanceof Error && 'code' in error && error.code === 'ENOSPC') throw new DomainError('BACKUP_DISK')
      throw error
    } finally {
      busy = false
      running--
      if (current?.lifetime.signal.aborted) await discard()
      else if (current) timer = setTimeout(() => void discard(), ttl).unref()
    }
  }
  async function start(db: string, size: number, copyConflicts: boolean) {
    await discard()
    current = { upload: await createUpload(db, size, copyConflicts), lifetime: new AbortController() }
    return current
  }
  async function process(db: string, entry: Batch, signal: AbortSignal, kinds?: TavernKind[], progress?: Progress) {
    const { upload, report } = entry
    if (!!kinds !== !!report) throw new Conflict('BACKUP_OFFSET')
    const job: ImportJob = {
      file: db,
      source: upload.source,
      copyConflicts: upload.copyConflicts,
      cancel: new Int32Array(new SharedArrayBuffer(4)),
      selection: kinds && report ? selectItems(report, kinds) : undefined,
    }
    const pending = AbortSignal.any([signal, entry.lifetime.signal])
    const result = { ticket: upload.ticket, ...(await processBatch(job, pending, progress)) }
    if (kinds) await discard()
    else {
      if (pending.aborted) throw new DomainError('REQUEST_CANCELLED')
      entry.report = result
    }
    return result
  }
  return {
    begin(size: number, copyConflicts = false) {
      return exclusive(async (db) => (await start(db, size, copyConflicts)).upload.status)
    },
    append(ticket: string, offset: number, request: Request) {
      return exclusive(() => lookup(ticket).upload.receive(request, offset))
    },
    scan(ticket: string, signal: AbortSignal, progress?: Progress) {
      return exclusive(async (db) => {
        const entry = lookup(ticket)
        try {
          return await process(db, entry, signal, undefined, progress)
        } catch (error) {
          if (signal.aborted || (error instanceof DomainError && !(error instanceof Conflict))) await discard()
          throw error
        }
      })
    },
    preview(request: Request, copyConflicts = false) {
      return exclusive(async (db) => {
        const size = Number(request.headers.get('content-length') ?? maxBackupBytes)
        const entry = await start(db, size, copyConflicts)
        try {
          await entry.upload.receive(request)
          return await process(db, entry, request.signal)
        } catch (error) {
          await discard()
          throw error
        }
      })
    },
    commit(ticket: string, kinds: TavernKind[], signal: AbortSignal, progress?: Progress) {
      return exclusive((db) => process(db, lookup(ticket), signal, kinds, progress))
    },
    async cancel(ticket: string) {
      if (current?.upload.ticket !== ticket) return
      current.lifetime.abort()
      if (!busy) await discard()
    },
    busy: () => busy,
    close: discard,
  }
}
