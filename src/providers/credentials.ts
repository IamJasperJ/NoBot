import { createSecretKey, type KeyObject, randomBytes, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import type { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import type { CredentialStore, OAuthCredential } from '@earendil-works/pi-ai'
import { DomainError } from '../i18n/index.ts'
import { databasePath, isBusy, openLocalDatabase } from '../storage/database.ts'
import { capabilitySchema, forgetModels } from './capabilities.ts'

export type Vault = ReturnType<typeof createVault>

// Each account owns a connection and its OAuth refresh queue. A busy provider never blocks another account.
export function createVault(root?: string) {
  const path = () => databasePath('auth', root)
  let database: DatabaseSync | undefined
  let closed = false

  function openDatabase() {
    if (closed) throw new DomainError('SESSION_EXPIRED')
    if (database) return database
    const db = openLocalDatabase('auth', root)
    db.exec(`
    CREATE TABLE IF NOT EXISTS prompt_key (id INTEGER PRIMARY KEY CHECK(id=1), secret BLOB NOT NULL) STRICT;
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
    ${capabilitySchema}
    CREATE TABLE IF NOT EXISTS shared_models (
      id TEXT PRIMARY KEY, endpoint_id TEXT NOT NULL REFERENCES endpoints(id) ON DELETE CASCADE,
      model TEXT NOT NULL, name TEXT NOT NULL COLLATE NOCASE UNIQUE, UNIQUE(endpoint_id,model)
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

  // Comparison keys stay out of chat backups. Load once per account, only for persisted generations.
  let comparison: KeyObject | undefined
  async function promptKey() {
    if (comparison) return comparison
    const read = (db: DatabaseSync) => db.prepare('SELECT secret FROM prompt_key WHERE id=1').get()?.secret
    const key =
      read(openDatabase()) ??
      (await write(undefined, (db) => {
        db.prepare('INSERT OR IGNORE INTO prompt_key VALUES (1,?)').run(randomBytes(32))
        return read(db)
      }))
    if (!(key instanceof Uint8Array) || key.length !== 32) throw new Error('Invalid prompt comparison key.')
    comparison = createSecretKey(key)
    return comparison
  }

  function getDeviceId(): string {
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
    if (!existsSync(path())) return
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
  function write<T>(signal: AbortSignal | undefined, update: (db: DatabaseSync) => Promise<T> | T) {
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

  const credentials: CredentialStore = {
    async read(provider, options) {
      options?.signal?.throwIfAborted()
      return readCredential(provider)
    },
    async list(options) {
      options?.signal?.throwIfAborted()
      if (!existsSync(path())) return []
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
  function providerAddress(id: string) {
    if (!existsSync(path())) return
    const row = openDatabase().prepare('SELECT base_url FROM provider_keys WHERE provider=?').get(id)
    return row?.base_url ? String(row.base_url) : undefined
  }

  function readProviderKey(id: string) {
    if (!existsSync(path())) return
    const row = openDatabase().prepare('SELECT * FROM provider_keys WHERE provider=?').get(id)
    if (!row) return
    return { apiKey: String(row.api_key), baseUrl: row.base_url ? String(row.base_url) : undefined }
  }

  function setProviderKey(id: string, config?: { apiKey: string; baseUrl?: string }) {
    return write(undefined, async (db) => {
      forgetModels(db, id)
      if (config)
        db.prepare('INSERT OR REPLACE INTO provider_keys VALUES(?,?,?)').run(id, config.apiKey, config.baseUrl ?? null)
      else db.prepare('DELETE FROM provider_keys WHERE provider=?').run(id)
    })
  }

  async function close() {
    await pending
    closed = true
    database?.close()
  }
  return {
    path,
    openDatabase,
    write,
    credentials,
    providerAddress,
    readProviderKey,
    setProviderKey,
    getDeviceId,
    promptKey,
    close,
  }
}

export const localVault = createVault()
export const { credentials, readProviderKey, setProviderKey, getDeviceId } = localVault
