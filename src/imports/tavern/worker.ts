import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { parentPort, workerData } from 'node:worker_threads'
import type { TavernProgress } from '../../../shared/tavern-import.ts'
import { ChatStore } from '../../chats/store.ts'
import type { ErrorCode } from '../../i18n/en.ts'
import { Conflict, DomainError } from '../../i18n/index.ts'
import { createVault } from '../../providers/credentials.ts'
import { createCatalog } from '../../providers/models.ts'
import { isBusy } from '../../storage/database.ts'
import type { Selection } from './context.ts'
import { type Report, runImport } from './run.ts'

export type ImportJob = {
  file: string
  source: { fd: number; length: number }
  cancel: Int32Array
  selection?: Selection
  copyConflicts: boolean
}
export type ImportResult = { report: Report } | { code: ErrorCode; conflict: boolean } | { progress: TavernProgress }

const { file, source, cancel, selection, copyConflicts } = workerData as ImportJob
const db = new DatabaseSync(file, { timeout: 250 })
const vault = createVault(dirname(file))
let last = 0
function check() {
  if (Atomics.load(cancel, 0)) throw new DomainError('REQUEST_CANCELLED')
}
function progress(value: TavernProgress) {
  const now = performance.now()
  if (!last || now - last > 250) {
    parentPort!.postMessage({ progress: value } satisfies ImportResult)
    last = now
  }
}
try {
  check()
  const store = new ChatStore(db, createCatalog(vault, { restricted: true }))
  const report = runImport(db, store, source, selection, check, { copyConflicts, progress })
  parentPort!.postMessage({ report } satisfies ImportResult)
} catch (cause) {
  const error = isBusy(cause) ? new Conflict('DATABASE_BUSY') : cause
  if (!(error instanceof DomainError)) throw error
  parentPort!.postMessage({ code: error.code, conflict: error instanceof Conflict } satisfies ImportResult)
} finally {
  await vault.close()
  db.close()
}
