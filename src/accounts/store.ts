import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { Account, Directory, Session } from '../../shared/accounts.ts'
import { Conflict, DomainError } from '../i18n/index.ts'
import { transaction } from '../storage/database.ts'
import { digest, hashPassword, secret, verifyPassword } from './passwords.ts'

const day = 86400000
export const sessionLifetime = 7 * day
type Login = { token: string; session: Session }
type Identity = { username: string; password: string }

const schema = `
  CREATE TABLE IF NOT EXISTS accounts (
    id TEXT PRIMARY KEY, username TEXT NOT NULL, normalized TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL,
    admin INTEGER NOT NULL CHECK(admin IN (0,1)), disabled INTEGER NOT NULL DEFAULT 0 CHECK(disabled IN (0,1)),
    created_at INTEGER NOT NULL, CHECK (admin = 0 OR disabled = 0)
  ) STRICT;
  CREATE UNIQUE INDEX IF NOT EXISTS first_admin ON accounts(admin) WHERE admin = 1;
  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY, token_hash TEXT UNIQUE NOT NULL, user_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS user_sessions ON sessions(user_id);
  CREATE TABLE IF NOT EXISTS invitations (
    id TEXT PRIMARY KEY, code_hash TEXT NOT NULL UNIQUE, expires_at INTEGER NOT NULL
  ) STRICT;
`

function account(row: Record<string, unknown>): Account {
  return { id: String(row.id), username: String(row.username), admin: !!row.admin }
}

export class Accounts {
  readonly db: DatabaseSync
  constructor(db: DatabaseSync) {
    this.db = db
    db.exec(schema)
    db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(Date.now())
    db.prepare('DELETE FROM invitations WHERE expires_at <= ?').run(Date.now())
  }

  initialized() {
    return !!this.db.prepare('SELECT 1 FROM accounts WHERE admin=1').get()
  }

  private create(username: string, hash: string, admin = false) {
    const id = randomUUID()
    const result = this.db
      .prepare(`INSERT INTO accounts(id,username,normalized,password_hash,admin,created_at)
      VALUES (?,?,?,?,?,?) ON CONFLICT(normalized) DO NOTHING`)
      .run(id, username, username.toLowerCase(), hash, Number(admin), Date.now())
    if (!result.changes) throw new Conflict('ACCOUNT_NAME_TAKEN')
    return { id, username, admin }
  }

  private issue(user: Account): Login {
    const token = secret()
    const session = { id: randomUUID(), account: user, expiresAt: Date.now() + sessionLifetime }
    this.db.prepare('DELETE FROM sessions WHERE expires_at<=?').run(Date.now())
    this.db
      .prepare('INSERT INTO sessions(id,token_hash,user_id,expires_at) VALUES(?,?,?,?)')
      .run(session.id, digest(token), user.id, session.expiresAt)
    return { token, session }
  }

  async initialize({ username, password }: Identity) {
    if (this.initialized()) throw new Conflict('ACCOUNT_INITIALIZED')
    // The first successful registration wins, even when two clients hashed their passwords concurrently.
    const hash = await hashPassword(password)
    return transaction(this.db, () => {
      if (this.initialized()) throw new Conflict('ACCOUNT_INITIALIZED')
      return this.issue(this.create(username, hash, true))
    })
  }

  async login({ username, password }: Identity) {
    const row = this.db
      .prepare('SELECT id,password_hash FROM accounts WHERE normalized=? AND disabled=0')
      .get(username.toLowerCase())
    const valid = await verifyPassword(password, row ? String(row.password_hash) : undefined)
    if (!row || !valid) throw new DomainError('ACCOUNT_LOGIN_FAILED')
    // Recheck authorization after scrypt. A password reset or suspension may have won the race.
    return transaction(this.db, () => {
      const current = this.db
        .prepare('SELECT id,username,admin FROM accounts WHERE id=? AND password_hash=? AND disabled=0')
        .get(row.id!, row.password_hash!)
      if (!current) throw new DomainError('ACCOUNT_LOGIN_FAILED')
      return this.issue(account(current))
    })
  }

  session(token?: string): Session | undefined {
    if (token?.length !== 43) return
    const row = this.db
      .prepare(`SELECT a.id,a.username,a.admin,s.id AS session_id,s.expires_at
    FROM sessions s JOIN accounts a ON a.id=s.user_id WHERE s.token_hash=? AND s.expires_at>? AND a.disabled=0`)
      .get(digest(token), Date.now())
    if (row) return { id: String(row.session_id), expiresAt: Number(row.expires_at), account: account(row) }
  }

  revoke(session: Session) {
    this.db.prepare('DELETE FROM sessions WHERE id=?').run(session.id)
  }

  async change(session: Session, current: string, password: string) {
    const user = session.account
    const row = this.db.prepare('SELECT password_hash FROM accounts WHERE id=?').get(user.id)
    if (!row || !(await verifyPassword(current, String(row.password_hash))))
      throw new DomainError('ACCOUNT_LOGIN_FAILED')
    const hash = await hashPassword(password)
    return transaction(this.db, () => {
      const changed = this.db
        .prepare(`UPDATE accounts SET password_hash=? WHERE id=? AND password_hash=? AND disabled=0
        AND EXISTS(SELECT 1 FROM sessions WHERE id=? AND user_id=accounts.id AND expires_at>?)`)
        .run(hash, user.id, row.password_hash!, session.id, Date.now())
      if (!changed.changes) throw new Conflict('SESSION_EXPIRED')
      this.db.prepare('DELETE FROM sessions WHERE user_id=?').run(user.id)
      return this.issue(user)
    })
  }

  directory(): Directory {
    return {
      members: this.db
        .prepare('SELECT id,username,admin,disabled,created_at FROM accounts ORDER BY created_at')
        .all()
        .map((row) => ({ ...account(row), disabled: !!row.disabled, createdAt: Number(row.created_at) })),
      invitations: this.db
        .prepare('SELECT id,expires_at FROM invitations WHERE expires_at>? ORDER BY expires_at')
        .all(Date.now())
        .map((row) => ({ id: String(row.id), expiresAt: Number(row.expires_at) })),
    }
  }

  async createMember({ username, password }: Identity) {
    return this.create(username, await hashPassword(password))
  }

  setDisabled(id: string, disabled: boolean) {
    transaction(this.db, () => {
      if (!this.db.prepare('UPDATE accounts SET disabled=? WHERE id=? AND admin=0').run(Number(disabled), id).changes)
        throw new DomainError('ACCOUNT_INVALID')
      if (disabled) this.db.prepare('DELETE FROM sessions WHERE user_id=?').run(id)
    })
  }

  invite() {
    const code = secret()
    const invite = { id: randomUUID(), expiresAt: Date.now() + day }
    this.db.prepare('DELETE FROM invitations WHERE expires_at<=?').run(Date.now())
    this.db.prepare('INSERT INTO invitations VALUES(?,?,?)').run(invite.id, digest(code), invite.expiresAt)
    return { ...invite, code }
  }

  revokeInvite(id: string) {
    this.db.prepare('DELETE FROM invitations WHERE id=?').run(id)
  }

  async redeem({ username, password, code }: Identity & { code: string }) {
    const key = digest(code)
    if (!this.db.prepare('SELECT 1 FROM invitations WHERE code_hash=? AND expires_at>?').get(key, Date.now()))
      throw new DomainError('INVITATION_INVALID')
    const hash = await hashPassword(password)
    return transaction(this.db, () => {
      const deleted = this.db.prepare('DELETE FROM invitations WHERE code_hash=? AND expires_at>?').run(key, Date.now())
      if (!deleted.changes) throw new DomainError('INVITATION_INVALID')
      return this.issue(this.create(username, hash))
    })
  }
}
