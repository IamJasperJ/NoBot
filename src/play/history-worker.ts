import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { parentPort, workerData } from 'node:worker_threads'
import { removeCard } from '../characters/removal.ts'
import { applyRemoval } from '../chats/removal.ts'
import { restoreVersion } from '../chats/restore.ts'
import { Conflict, DomainError } from '../i18n/index.ts'
import type { HistoryJob } from './files.ts'
import { forkChat } from './fork.ts'

const { file, job } = workerData as { file: string; job: HistoryJob }
const db = new DatabaseSync(file, { timeout: 80 })
try {
  db.exec('PRAGMA foreign_keys=ON; PRAGMA secure_delete=ON')
  if (job.kind === 'card') {
    parentPort!.postMessage(removeCard(db, job.request))
  } else if (job.kind === 'remove') {
    parentPort!.postMessage(applyRemoval(db, job.chat, job.target))
  } else if (job.kind === 'restore') {
    parentPort!.postMessage({ cursor: restoreVersion(db, job.request) })
  } else if (job.kind === 'fork') {
    parentPort!.postMessage({ cursor: forkChat(db, job.request) })
  } else {
    const { ChatStore } = await import('../chats/store.ts')
    const { createAndSelect } = await import('./files.ts')
    const { createCatalog } = await import('../providers/models.ts')
    const { createVault } = await import('../providers/credentials.ts')
    const vault = createVault(dirname(file))
    try {
      const store = new ChatStore(db, createCatalog(vault, { restricted: true }))
      parentPort!.postMessage({ cursor: createAndSelect(store, job.worldId, job.request) })
    } finally {
      await vault.close()
    }
  }
} catch (error) {
  if (!(error instanceof DomainError)) throw error
  parentPort!.postMessage({ code: error.code, conflict: error instanceof Conflict })
} finally {
  db.close()
}
