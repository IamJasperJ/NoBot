import { link, lstat, mkdir, mkdtemp, open, rm, rmdir } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { backup, DatabaseSync } from 'node:sqlite'
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads'
import { commandInputSchema } from '../chats/command-input.ts'
import { versionSchema } from '../chats/version-schema.ts'
import { DomainError } from '../i18n/index.ts'
import { personaBookSchema } from '../lore/book-schema.ts'
import { DEFAULT_WORLD_ID } from '../worlds/world.ts'
import { greetingSchema, initializeChatDatabase, readIndexes } from './schema.ts'

const filename = 'nobot.sqlite'

function schema(db: DatabaseSync) {
  return db
    .prepare("SELECT type,name,tbl_name,sql FROM main.sqlite_schema WHERE name NOT GLOB 'sqlite_*' ORDER BY type,name")
    .all()
}

// Validate the private staging copy. Full integrity scans never run on the request thread.
function verify(file: string) {
  const copy = new DatabaseSync(file)
  const reference = new DatabaseSync(':memory:')
  try {
    initializeChatDatabase(reference)
    copy.exec(readIndexes + greetingSchema + commandInputSchema + versionSchema + personaBookSchema)
    if (JSON.stringify(schema(copy)) !== JSON.stringify(schema(reference))) return false
    if (!copy.prepare('SELECT 1 FROM worlds WHERE id=?').get(DEFAULT_WORLD_ID)) return false
    if (copy.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok') return false
    if (copy.prepare('PRAGMA foreign_key_check').get()) return false
    // Publish one self-contained file even if the live connection uses WAL.
    return copy.prepare('PRAGMA journal_mode=DELETE').get()?.journal_mode === 'delete'
  } finally {
    reference.close()
    copy.close()
  }
}

if (!isMainThread && workerData?.task === 'nobot.snapshot') {
  parentPort!.postMessage(verify(workerData.file))
}

async function validate(file: string) {
  const ok = await new Promise<boolean>((done) => {
    const worker = new Worker(new URL(import.meta.url), {
      workerData: { task: 'nobot.snapshot', file },
      execArgv: [],
      env: {},
    })
    let valid = false
    worker.once('message', (message) => {
      valid = message === true
    })
    worker.once('error', () => done(false))
    worker.once('exit', (status) => done(status === 0 && valid))
  })
  if (!ok) throw new DomainError('SNAPSHOT_INVALID')
}

function checkSource(db: DatabaseSync) {
  if (db.isTransaction) throw new DomainError('SNAPSHOT_IN_TRANSACTION')
  // Refuse credential stores before copying a single page. Attached databases are never selected.
  if (
    basename(db.location() ?? '') === 'auth.sqlite' ||
    !db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name='chats'").get() ||
    db.prepare("SELECT 1 FROM main.sqlite_schema WHERE name IN ('oauth','provider_keys','installation')").get()
  )
    throw new DomainError('SNAPSHOT_INVALID')
}

export async function saveSnapshot(db: DatabaseSync, destination: string): Promise<string> {
  checkSource(db)
  const directory = resolve(destination)
  // Exclusive creation prevents concurrent callers from overwriting an existing snapshot or live database.
  await mkdir(directory, { mode: 0o700 })
  try {
    const stage = await mkdtemp(join(directory, '.staging-'))
    const target = join(directory, filename)
    try {
      const file = join(stage, filename)
      await (await open(file, 'wx', 0o600)).close()
      checkSource(db)
      await backup(db, file, { source: 'main' })
      await validate(file)
      await link(file, target)
    } finally {
      await rm(stage, { recursive: true, force: true })
    }
    return target
  } catch (error) {
    // Never recursively remove the destination. An unrelated file may have appeared there.
    await rmdir(directory).catch(() => {})
    throw error
  }
}

// Only accept standalone snapshots from a trusted local source, never a live WAL database.
export async function restoreSnapshot(source: string, destination: string): Promise<string> {
  const path = resolve(source)
  const file = (await lstat(path)).isDirectory() ? join(path, filename) : path
  if (basename(file) !== filename || !(await lstat(file)).isFile()) throw new DomainError('SNAPSHOT_INVALID')
  const handle = await open(file, 'r')
  try {
    const header = Buffer.alloc(20)
    await handle.read(header)
    if (header.toString('ascii', 0, 16) !== 'SQLite format 3\0' || header[18] !== 1 || header[19] !== 1)
      throw new DomainError('SNAPSHOT_INVALID')
  } finally {
    await handle.close()
  }
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    return await saveSnapshot(db, destination)
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ERR_SQLITE_ERROR')
      throw new DomainError('SNAPSHOT_INVALID')
    throw error
  } finally {
    db.close()
  }
}
