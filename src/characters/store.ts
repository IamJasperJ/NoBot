import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { HookBus } from '../hooks/bus.ts'
import { Conflict, DomainError } from '../i18n/index.ts'
import { transaction } from '../storage/database.ts'
import { type Character, type CharacterPatch, type NewCharacter, parseCharacter, patchCharacter } from './character.ts'

export function readCharacterData(row: { name: unknown; avatar: unknown; definition: unknown }) {
  const definition: unknown = JSON.parse(String(row.definition))
  if (!definition || typeof definition !== 'object' || Array.isArray(definition))
    throw new DomainError('INVALID_CHARACTER_CARD')
  return parseCharacter({ ...definition, name: row.name, avatar: row.avatar })
}

export interface CatalogQuery {
  after?: string
  limit?: number
  q?: string
  tag?: string
  archived?: boolean
}

export class CharacterStore {
  private db: DatabaseSync

  private readonly hooks?: HookBus
  constructor(db: DatabaseSync, hooks?: HookBus) {
    this.hooks = hooks
    this.db = db
  }

  list(archived = false) {
    const filter = archived ? 'IS NOT NULL' : 'IS NULL'
    return this.db
      .prepare(`SELECT id, name, avatar FROM characters WHERE archived_at ${filter} ORDER BY name, id`)
      .all()
      .map((row) => ({
        id: String(row.id),
        name: String(row.name),
        avatar: row.avatar === null ? null : String(row.avatar),
      }))
  }

  catalog(query: CatalogQuery = {}) {
    const conditions: string[] = []
    const args: Record<string, number | string> = { size: query.limit ?? -1 }
    if (query.after) {
      const row = this.db.prepare('SELECT updated_at FROM characters WHERE id=?').get(query.after)
      if (!row) throw new DomainError('STALE_LIST')
      conditions.push('(updated_at<$at OR (updated_at=$at AND id>$after))')
      args.at = Number(row.updated_at)
      args.after = query.after
    }
    if (query.archived !== undefined)
      conditions.push(query.archived ? 'archived_at IS NOT NULL' : 'archived_at IS NULL')
    if (query.q) {
      conditions.push('instr(lower(name),lower($query))>0')
      args.query = query.q
    }
    if (query.tag) {
      conditions.push(`EXISTS(SELECT 1 FROM json_each(json_extract(definition,'$.tags')) WHERE value=$tag)`)
      args.tag = query.tag
    }
    return this.db
      .prepare(`SELECT id,name,avatar,archived_at,updated_at,
        substr(json_extract(definition,'$.description'),1,140) AS preview,
        json_extract(definition,'$.tags') AS tags
      FROM characters ${conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''}
      ORDER BY updated_at DESC,id LIMIT $size`)
      .all(args)
      .map((row) => ({
        id: String(row.id),
        name: String(row.name),
        avatar: row.avatar === null ? null : String(row.avatar),
        archivedAt: row.archived_at === null ? null : Number(row.archived_at),
        updatedAt: Number(row.updated_at),
        preview: String(row.preview ?? ''),
        tags: JSON.parse(String(row.tags ?? '[]')) as string[],
      }))
  }

  private read(id: string) {
    const row = this.db.prepare('SELECT * FROM characters WHERE id = ?').get(id)
    if (!row) throw new DomainError('CHARACTER_NOT_FOUND')
    return {
      data: readCharacterData({ name: row.name, avatar: row.avatar, definition: row.definition }),
      id,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
      archivedAt: row.archived_at === null ? null : Number(row.archived_at),
    }
  }

  get(id: string): Character {
    const { data, ...metadata } = this.read(id)
    return { ...data, ...metadata }
  }

  create(input: NewCharacter) {
    const { name, avatar, ...definition } = parseCharacter(input)
    const id = randomUUID()
    const now = Date.now()
    this.db
      .prepare(`
      INSERT INTO characters(id, name, avatar, definition, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `)
      .run(id, name, avatar, JSON.stringify(definition), now, now)
    const card = this.get(id)
    this.hooks?.emit('character.changed', { worldId: null, characterId: id, change: 'created' })
    return card
  }

  // Copy the base definition only. The avatar is content-addressed; chat and world bindings belong to the source ID.
  duplicate(id: string, options: { name?: string; updatedAt?: number } = {}) {
    return transaction(this.db, () => {
      const { data, updatedAt } = this.read(id)
      if (options.updatedAt !== undefined && options.updatedAt !== updatedAt) throw new Conflict('CHARACTER_CONFLICT')
      return this.create({ ...data, name: options.name ?? data.name })
    })
  }

  update(id: string, patch: CharacterPatch) {
    const { data, updatedAt } = this.read(id)
    const { name, avatar, ...definition } = patchCharacter(data, patch)
    // Reject stale writes if another client has updated the card.
    const result = this.db
      .prepare(`
      UPDATE characters SET name = ?, avatar = ?, definition = ?, updated_at = max(updated_at + 1, ?)
      WHERE id = ? AND updated_at = ?
    `)
      .run(name, avatar, JSON.stringify(definition), Date.now(), id, updatedAt)
    if (!result.changes) throw new Conflict('CHARACTER_CONFLICT')
    const card = this.get(id)
    this.hooks?.emit('character.changed', { worldId: null, characterId: id, change: 'updated' })
    return card
  }

  // Archiving preserves the character ID so chats can still reference the card.
  setArchived(id: string, archived: boolean) {
    const now = Date.now()
    const result = this.db
      .prepare(`
      UPDATE characters SET archived_at = ?, updated_at = max(updated_at + 1, ?) WHERE id = ?
    `)
      .run(archived ? now : null, now, id)
    if (!result.changes) throw new DomainError('CHARACTER_NOT_FOUND')
    this.hooks?.emit('character.changed', {
      worldId: null,
      characterId: id,
      change: archived ? 'archived' : 'restored',
    })
  }
}
