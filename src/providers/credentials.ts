import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import type { CredentialStore, OAuthCredential } from '@earendil-works/pi-ai'
import { DomainError } from '../i18n/index.ts'
import { dataDirectory, isBusy, openLocalDatabase } from '../storage/database.ts'

export const authDatabasePath = join(dataDirectory, 'auth.sqlite')
let database: DatabaseSync | undefined

export function openDatabase() {
  if (database) return database
  const db = openLocalDatabase(authDatabasePath)
  db.exec(`
    CREATE TABLE IF NOT EXISTS installation (id INTEGER PRIMARY KEY, device TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS provider_keys(provider TEXT PRIMARY KEY, api_key TEXT NOT NULL, base_url TEXT) STRICT;
    CREATE TABLE IF NOT EXISTS endpoints (
      id TEXT PRIMARY KEY, name TEXT NOT NULL COLLATE NOCASE UNIQUE, base_url TEXT NOT NULL,
      api_key TEXT NOT NULL, context_window INTEGER NOT NULL, max_tokens INTEGER NOT NULL,
      revision INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS endpoint_options (
      endpoint TEXT PRIMARY KEY REFERENCES endpoints(id) ON DELETE CASCADE,
      headers TEXT NOT NULL CHECK(json_valid(headers)),
      settings TEXT NOT NULL CHECK(json_valid(settings))
    ) STRICT;
    CREATE TABLE IF NOT EXISTS oauth (provider TEXT PRIMARY KEY, credential TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS plugin_secrets (
      plugin TEXT NOT NULL, name TEXT NOT NULL, secret TEXT NOT NULL, base_url TEXT,
      PRIMARY KEY (plugin, name)
    ) STRICT;
  `)
  db.exec('PRAGMA busy_timeout=0')
  database = db
  return db
}

export function getDeviceId(): string {
  const db = openDatabase()
  const existing = db.prepare('SELECT device FROM installation WHERE id=1').get()
  if (existing) return String(existing.device)
  db.prepare('INSERT OR IGNORE INTO installation VALUES (1, ?)').run(randomUUID())
  return String(db.prepare('SELECT device FROM installation WHERE id = 1').get()!.device)
}

function isOAuthCredential(value: unknown): value is OAuthCredential {
  if (!value || typeof value !== 'object') return false
  return (
    'type' in value &&
    value.type === 'oauth' &&
    'access' in value &&
    typeof value.access === 'string' &&
    'refresh' in value &&
    typeof value.refresh === 'string' &&
    'expires' in value &&
    Number.isFinite(value.expires)
  )
}

function readCredential(provider: string): OAuthCredential | undefined {
  if (!existsSync(authDatabasePath)) return
  const row = openDatabase().prepare('SELECT credential FROM oauth WHERE provider = ?').get(provider)
  if (!row) return
  try {
    const value: unknown = JSON.parse(String(row.credential))
    if (isOAuthCredential(value)) return value
  } catch {
    // JSON errors can quote the credential. Report a generic error below.
  }
  throw new DomainError('INVALID_OAUTH_CREDENTIALS')
}

// Queue local writes and use SQLite to serialize writers across processes.
// Pi checks whether the token still needs refreshing after acquiring the lock.
async function beginWrite(db: DatabaseSync, signal?: AbortSignal) {
  const deadline = performance.now() + 20000
  while (true) {
    signal?.throwIfAborted()
    try {
      db.exec('BEGIN IMMEDIATE')
      return
    } catch (error) {
      if (!isBusy(error) || performance.now() >= deadline) throw error
      await delay(50, undefined, { signal })
    }
  }
}

let pending = Promise.resolve()
export function write<T>(signal: AbortSignal | undefined, update: (db: DatabaseSync) => Promise<T> | T) {
  const task = pending.then(async () => {
    signal?.throwIfAborted()
    const db = openDatabase()
    await beginWrite(db, signal)
    try {
      signal?.throwIfAborted()
      const result = await update(db)
      db.exec('COMMIT')
      return result
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK')
      throw error
    }
  })
  // Propagate failure to this caller while allowing the next queued write to run.
  pending = task.then(
    () => undefined,
    () => undefined,
  )
  return task
}

export const credentials: CredentialStore = {
  async read(provider, options) {
    options?.signal?.throwIfAborted()
    return readCredential(provider)
  },
  async list(options) {
    options?.signal?.throwIfAborted()
    if (!existsSync(authDatabasePath)) return []
    const rows = openDatabase().prepare('SELECT provider FROM oauth').all()
    return rows.map((row) => ({ providerId: String(row.provider), type: 'oauth' as const }))
  },
  modify(provider, change, options) {
    return write(options?.signal, async (db) => {
      const current = readCredential(provider)
      const next = await change(current)
      if (!next) return current
      if (next.type !== 'oauth') throw new DomainError('INVALID_CREDENTIAL_TYPE')
      db.prepare('INSERT OR REPLACE INTO oauth VALUES (?, ?)').run(provider, JSON.stringify(next))
      return next
    })
  },
  async delete(provider, options) {
    await write(options?.signal, async (db) => {
      db.prepare('DELETE FROM oauth WHERE provider = ?').run(provider)
    })
  },
}
// Keep keys on the server and bind each key to its original endpoint to prevent accidental disclosure.
export function readProviderKey(id: string) {
  if (!existsSync(authDatabasePath)) return
  const row = openDatabase().prepare('SELECT * FROM provider_keys WHERE provider=?').get(id)
  if (!row) return
  return { apiKey: String(row.api_key), baseUrl: row.base_url ? String(row.base_url) : undefined }
}

export function setProviderKey(id: string, config?: { apiKey: string; baseUrl?: string }) {
  return write(undefined, async (db) => {
    if (config)
      db.prepare('INSERT OR REPLACE INTO provider_keys VALUES(?,?,?)').run(id, config.apiKey, config.baseUrl ?? null)
    else db.prepare('DELETE FROM provider_keys WHERE provider=?').run(id)
  })
}
