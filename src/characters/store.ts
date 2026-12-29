import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { HookBus } from '../hooks/bus.ts'
import { Conflict, DomainError } from '../i18n/index.ts'
import type { CardBooks } from '../lore/card-books.ts'
import { transaction } from '../storage/database.ts'
import { DEFAULT_WORLD_ID } from '../worlds/world.ts'
import {
  type Character,
  type CharacterData,
  type CharacterPatch,
  type NewCharacter,
  parseCharacter,
  patchCharacter,
} from './character.ts'
import { cardImpact } from './removal.ts'

export function readCharacterData(row: { name: unknown; avatar: unknown; definition: unknown; assets?: unknown }) {
  const definition: unknown = JSON.parse(String(row.definition))
  if (!definition || typeof definition !== 'object' || Array.isArray(definition))
    throw new DomainError('INVALID_CHARACTER_CARD')
  if (row.assets != null) {
    if (!('v3' in definition) || !definition.v3 || typeof definition.v3 !== 'object')
      throw new DomainError('INVALID_CHARACTER_CARD')
    definition.v3 = { ...definition.v3, assets: JSON.parse(String(row.assets)) }
  }
  return parseCharacter({ ...definition, name: row.name, avatar: row.avatar })
}

function encodeCard({ name, avatar, v3, ...fields }: CharacterData) {
  const { assets, ...metadata } = v3 ?? {}
  const definition = JSON.stringify(v3 ? { ...fields, v3: metadata } : fields)
  return { name, avatar, definition, assets }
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
  private readonly cardBooks: CardBooks
  constructor(db: DatabaseSync, cardBooks: CardBooks, hooks?: HookBus) {
    this.cardBooks = cardBooks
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

  // Fetch only visible tag references when the filter opens. The normal cast list stays lightweight.
  tags(world: number) {
    const rows = this.db.prepare(`SELECT c.id,
        coalesce(json_extract(w.overrides,'$.tags'),json_extract(c.definition,'$.tags')) AS tags
      FROM characters c LEFT JOIN world_characters w ON w.character_id=c.id AND w.world_id=$world
      WHERE c.archived_at IS NULL AND ($world=$defaultWorld OR w.character_id IS NOT NULL)
      ORDER BY c.updated_at DESC,c.id`)
    const tags = new Map<string, string[]>()
    for (const row of rows.iterate({ world, defaultWorld: DEFAULT_WORLD_ID })) {
      for (const tag of JSON.parse(String(row.tags ?? '[]')) as string[]) {
        const ids = tags.get(tag)
        if (ids) ids.push(String(row.id))
        else tags.set(tag, [String(row.id)])
      }
    }
    return Array.from(tags, ([tag, ids]) => ({ tag, ids }))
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

  version(id: string) {
    const row = this.db.prepare('SELECT updated_at FROM characters INDEXED BY character_profile WHERE id=?').get(id)
    if (!row) throw new DomainError('CHARACTER_NOT_FOUND')
    return Number(row.updated_at)
  }

  private read(id: string) {
    const row = this.db
      .prepare(
        'SELECT c.*, a.assets FROM characters c LEFT JOIN character_assets a ON c.id=a.character_id WHERE c.id=?',
      )
      .get(id)
    if (!row) throw new DomainError('CHARACTER_NOT_FOUND')
    return {
      data: readCharacterData({ name: row.name, avatar: row.avatar, definition: row.definition, assets: row.assets }),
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

  private saveAssets(id: string, assets: NonNullable<CharacterData['v3']>['assets']) {
    if (!assets) return
    this.db
      .prepare(`INSERT INTO character_assets VALUES (?,?)
      ON CONFLICT(character_id) DO UPDATE SET assets=excluded.assets`)
      .run(id, JSON.stringify(assets))
  }

  create(input: NewCharacter) {
    const { name, avatar, definition, assets } = encodeCard(parseCharacter(input))
    const id = randomUUID()
    const now = Date.now()
    return transaction(this.db, () => {
      this.db
        .prepare(`
        INSERT INTO characters(id, name, avatar, definition, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `)
        .run(id, name, avatar, definition, now, now)
      this.saveAssets(id, assets)
      const card = this.get(id)
      if (card.characterBook) this.cardBooks.attach(DEFAULT_WORLD_ID, card)
      this.hooks?.emit('character.changed', { worldId: null, characterId: id, change: 'created' })
      return card
    })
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
    return this.write(
      id,
      updatedAt,
      patchCharacter(data, patch),
      patch.v3?.assets !== undefined,
      patch.characterBook !== undefined,
    )
  }

  assertCurrent(id: string, updatedAt: number) {
    const row = this.db.prepare('SELECT avatar FROM characters WHERE id=? AND updated_at=?').get(id, updatedAt)
    if (!row) throw new Conflict('CHARACTER_CONFLICT')
    return row
  }

  // Replacements keep the character identity, local chat overrides and any portrait absent from the source.
  replace(id: string, updatedAt: number, input: CharacterData) {
    const current = this.assertCurrent(id, updatedAt)
    const avatar = input.avatar ?? (current.avatar === null ? null : String(current.avatar))
    return this.write(id, updatedAt, { ...input, avatar }, true, true)
  }

  private write(id: string, updatedAt: number, data: CharacterData, replaceAssets: boolean, replaceBook: boolean) {
    const { name, avatar, definition, assets } = encodeCard(data)
    // Reject stale writes if another client has updated the card.
    return transaction(this.db, () => {
      const result = this.db
        .prepare(`
        UPDATE characters SET name = ?, avatar = ?, definition = ?, updated_at = max(updated_at + 1, ?)
        WHERE id = ? AND updated_at = ?
      `)
        .run(name, avatar, definition, Date.now(), id, updatedAt)
      if (!result.changes) throw new Conflict('CHARACTER_CONFLICT')
      if (replaceAssets) {
        if (assets) this.saveAssets(id, assets)
        else this.db.prepare('DELETE FROM character_assets WHERE character_id=?').run(id)
      }
      const card = this.get(id)
      if (replaceBook) this.cardBooks.replace(card)
      this.hooks?.emit('character.changed', { worldId: null, characterId: id, change: 'updated' })
      return card
    })
  }

  removal(id: string) {
    return cardImpact(this.db, id)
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
