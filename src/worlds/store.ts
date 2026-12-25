import type { DatabaseSync } from 'node:sqlite'
import type { HookBus } from '../hooks/bus.ts'
import { Conflict, DomainError } from '../i18n/index.ts'
import { transaction } from '../storage/database.ts'
import { DEFAULT_WORLD_ID, parseWorld, type World } from './world.ts'

export class WorldStore {
  private db: DatabaseSync

  private readonly hooks?: HookBus
  constructor(db: DatabaseSync, hooks?: HookBus) {
    this.hooks = hooks
    this.db = db
  }

  selectedId() {
    const row = this.db.prepare('SELECT id FROM worlds WHERE selected = 1').get()
    return row ? Number(row.id) : DEFAULT_WORLD_ID
  }

  list() {
    return this.db
      .prepare(`
      SELECT w.id, w.name, (SELECT count(*) FROM chats WHERE world_id = w.id) AS chats
      FROM worlds w ORDER BY w.id
    `)
      .all()
  }

  get(id: number): World {
    const row = this.db.prepare('SELECT * FROM worlds WHERE id = ?').get(id)
    if (!row) throw new DomainError('WORLD_NOT_FOUND')
    return {
      id,
      name: String(row.name),
      description: String(row.description),
      worldTime: row.world_time === null ? null : String(row.world_time),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    }
  }

  remove(id: number, expected: number) {
    if (id === DEFAULT_WORLD_ID) throw new DomainError('DEFAULT_WORLD_DELETE_FORBIDDEN')
    return transaction(this.db, () => {
      if (this.db.prepare('SELECT 1 FROM chats WHERE world_id=? LIMIT 1').get(id))
        throw new DomainError('WORLD_HAS_CHATS')
      this.db.prepare('DELETE FROM world_characters WHERE world_id=?').run(id)
      const result = this.db.prepare('DELETE FROM worlds WHERE id=? AND updated_at=?').run(id, expected)
      if (!result.changes) throw new Conflict('WORLD_CONFLICT')
      this.db
        .prepare('UPDATE worlds SET selected=1 WHERE id=? AND NOT EXISTS (SELECT 1 FROM worlds WHERE selected=1)')
        .run(DEFAULT_WORLD_ID)
      this.hooks?.emit('world.changed', { worldId: id, change: 'deleted' })
    })
  }

  create(name: string, description = '', worldTime: string | null = null) {
    const data = parseWorld({ name, description, worldTime })
    const now = Date.now()
    const result = this.db
      .prepare(
        `INSERT INTO worlds(name,description,world_time,created_at,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(name) DO NOTHING`,
      )
      .run(data.name, data.description, data.worldTime, now, now)
    if (!result.changes) throw new DomainError('WORLD_NAME_TAKEN')
    const world = this.get(Number(result.lastInsertRowid))
    this.hooks?.emit('world.changed', { worldId: world.id, change: 'created' })
    return world
  }

  update(id: number, patch: unknown) {
    if (id === DEFAULT_WORLD_ID) throw new DomainError('DEFAULT_WORLD_READ_ONLY')
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new DomainError('INVALID_WORLD_SETTINGS')
    const { name, description, worldTime, updatedAt } = this.get(id)
    const next = parseWorld({ name, description, worldTime, ...patch })
    const result = this.db
      .prepare(`
      UPDATE OR IGNORE worlds SET name = ?, description = ?, world_time = ?, updated_at = max(updated_at+1, ?)
      WHERE id = ? AND updated_at = ?
    `)
      .run(next.name, next.description, next.worldTime, Date.now(), id, updatedAt)
    if (!result.changes) throw new Conflict('WORLD_SETTINGS_CONFLICT')
    const world = this.get(id)
    this.hooks?.emit('world.changed', { worldId: id, change: 'updated' })
    return world
  }
}
