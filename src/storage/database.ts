import { closeSync, constants, fchmodSync, mkdirSync, openSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Conflict } from '../i18n/index.ts'

type DatabaseName = 'auth' | 'nobot'

// Both databases and attached transactions must use the same root for the life of the process.
let directory: string | undefined
export function setDataDirectory(path: string) {
  if (directory !== undefined) throw new Error('The data directory is already in use.')
  directory = resolve(path)
}

export function databasePath(name: DatabaseName) {
  directory ??= join(import.meta.dirname, '..', '..', 'data')
  return join(directory, `${name}.sqlite`)
}

export function openLocalDatabase(name: DatabaseName) {
  const path = databasePath(name)
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const fd = openSync(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600)
  try {
    fchmodSync(fd, 0o600)
  } finally {
    closeSync(fd)
  }

  // Keep the timeout short because synchronous lock waits block the event loop.
  const db = new DatabaseSync(path, { timeout: 80 })
  db.exec('PRAGMA foreign_keys = ON; PRAGMA secure_delete = ON;')
  return db
}
export function isBusy(error: unknown) {
  return error instanceof Error && 'errcode' in error && error.errcode === 5
}

// Each connection owns a queue for the current outermost write. A rollback discards the whole queue.
type Callback = () => void
const pending = new WeakMap<DatabaseSync, Map<object, Callback>>()

export function afterCommit(db: DatabaseSync, callback: Callback, key: object = callback) {
  const queue = pending.get(db)
  if (queue) queue.set(key, callback)
  else if (!db.isTransaction) callback()
  // Raw transactions opened outside NoBot do not expose a reliable commit boundary.
}

// Only the outermost transaction commits or rolls back. All nested operations must be synchronous.
export function transaction<T>(db: DatabaseSync, operation: () => T): T {
  if (db.isTransaction) return operation()
  const notifications = new Map<object, Callback>()
  let result: T
  try {
    db.exec('BEGIN IMMEDIATE')
    pending.set(db, notifications)
    result = operation()
    db.exec('COMMIT')
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK')
    if (isBusy(error)) throw new Conflict('DATABASE_BUSY')
    throw error
  } finally {
    pending.delete(db)
  }
  // Observers may read or start a new transaction. Never run them while holding a write lock.
  for (const publish of notifications.values()) publish()
  return result
}
