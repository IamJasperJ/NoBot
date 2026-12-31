import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { parentPort, workerData } from 'node:worker_threads'
import { ChatStore } from '../../chats/store.ts'
import type { ErrorCode } from '../../i18n/en.ts'
import { Conflict, DomainError } from '../../i18n/index.ts'
import { createVault } from '../../providers/credentials.ts'
import { createCatalog } from '../../providers/models.ts'
import { isBusy } from '../../storage/database.ts'
import type { Selection } from './context.ts'
import { type Report, runImport } from './run.ts'

export type ImportJob = { file: string; bytes: ArrayBuffer; cancel: Int32Array; selection?: Selection }
export type ImportResult = { bytes: ArrayBuffer } & ({ report: Report } | { code: ErrorCode; conflict: boolean })

const { file, bytes, cancel, selection } = workerData as ImportJob
const db = new DatabaseSync(file, { timeout: 250 })
const vault = createVault(dirname(file))
function check() {
  if (Atomics.load(cancel, 0)) throw new DomainError('REQUEST_CANCELLED')
}
try {
  check()
  const store = new ChatStore(db, createCatalog(vault, { restricted: true }))
  const report = runImport(db, store, Buffer.from(bytes), selection, check)
  parentPort!.postMessage({ report, bytes } satisfies ImportResult, [bytes])
} catch (cause) {
  const error = isBusy(cause) ? new Conflict('DATABASE_BUSY') : cause
  if (!(error instanceof DomainError)) throw error
  parentPort!.postMessage({ code: error.code, conflict: error instanceof Conflict, bytes } satisfies ImportResult, [
    bytes,
  ])
} finally {
  await vault.close()
  db.close()
}
