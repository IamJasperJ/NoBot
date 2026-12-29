import type { DatabaseSync } from 'node:sqlite'
import type { CharacterStore } from '../characters/store.ts'
import type { HookBus } from '../hooks/bus.ts'
import { Conflict, DomainError } from '../i18n/index.ts'
import type { CardBooks } from '../lore/card-books.ts'
import { transaction } from '../storage/database.ts'
import { resolveWorldCharacter, type WorldOverrides } from './overrides.ts'
import { DEFAULT_WORLD_ID } from './world.ts'

export class WorldCharacterStore {
  private db: DatabaseSync
  private cards: CharacterStore

  private readonly hooks?: HookBus

  private readonly cardBooks: CardBooks
  constructor(db: DatabaseSync, cards: CharacterStore, cardBooks: CardBooks, hooks?: HookBus) {
    this.cardBooks = cardBooks
    this.db = db
    this.hooks = hooks
    this.cards = cards
  }

  list(worldId: number) {
    if (worldId === DEFAULT_WORLD_ID) return this.cards.list()
    return this.db
      .prepare(`
      SELECT c.id, coalesce(json_extract(w.overrides, '$.name'), c.name) AS name,
        CASE WHEN json_type(w.overrides, '$.avatar') IS NULL THEN c.avatar
             ELSE json_extract(w.overrides, '$.avatar') END AS avatar
      FROM world_characters w JOIN characters c ON w.character_id = c.id
      WHERE w.world_id = ? AND c.archived_at IS NULL ORDER BY name, c.id
    `)
      .all(worldId)
      .map((row) => ({
        id: String(row.id),
        name: String(row.name),
        avatar: row.avatar === null ? null : String(row.avatar),
      }))
  }

  add(worldId: number, characterId: string) {
    if (worldId === DEFAULT_WORLD_ID) throw new DomainError('DEFAULT_WORLD_ORIGINAL_ONLY')
    const card = this.cards.get(characterId)
    if (card.archivedAt !== null) throw new DomainError('CHARACTER_ARCHIVED')
    return transaction(this.db, () => {
      const result = this.db
        .prepare(`
      INSERT INTO world_characters(world_id, character_id) VALUES (?, ?)
      ON CONFLICT(world_id, character_id) DO NOTHING
    `)
        .run(worldId, characterId)
      if (!result.changes) throw new DomainError('DUPLICATE_WORLD_CHARACTER')
      if (card.characterBook) this.cardBooks.attach(worldId, card)
      const member = this.get(worldId, characterId)
      this.hooks?.emit('cast.changed', { worldId, characterId, change: 'added' })
      return member
    })
  }

  remove(worldId: number, characterId: string) {
    if (worldId === DEFAULT_WORLD_ID) throw new DomainError('DEFAULT_WORLD_ORIGINAL_ONLY')
    if (
      this.db
        .prepare(`SELECT 1 FROM chat_participants p JOIN chats c ON c.id=p.chat_id
        WHERE c.world_id=? AND p.character_id=? LIMIT 1`)
        .get(worldId, characterId)
    )
      throw new DomainError('WORLD_CHARACTER_IN_USE')
    if (
      !this.db.prepare('DELETE FROM world_characters WHERE world_id=? AND character_id=?').run(worldId, characterId)
        .changes
    )
      throw new DomainError('WORLD_CHARACTER_REQUIRED')
    this.hooks?.emit('cast.changed', { worldId, characterId, change: 'removed' })
  }

  private read(worldId: number, characterId: string) {
    if (worldId === DEFAULT_WORLD_ID) return { overrides: {}, revision: 0 }
    const row = this.db
      .prepare('SELECT overrides, revision FROM world_characters WHERE world_id = ? AND character_id = ?')
      .get(worldId, characterId)
    if (!row) throw new DomainError('WORLD_CHARACTER_REQUIRED')
    const overrides: WorldOverrides = JSON.parse(String(row.overrides))
    return { overrides, revision: Number(row.revision) }
  }

  get(worldId: number, characterId: string) {
    const { overrides, revision } = this.read(worldId, characterId)
    return resolveWorldCharacter(worldId, this.cards.get(characterId), overrides, revision)
  }

  update(worldId: number, characterId: string, patch: unknown, expected?: number) {
    if (worldId === DEFAULT_WORLD_ID) throw new DomainError('DEFAULT_WORLD_OVERRIDES_FORBIDDEN')
    if (!patch || typeof patch !== 'object' || Array.isArray(patch))
      throw new DomainError('INVALID_WORLD_CHARACTER_SETTINGS')
    const { overrides, revision } = this.read(worldId, characterId)
    const card = this.cards.get(characterId)
    if (expected !== undefined && revision !== expected) throw new Conflict('WORLD_CHARACTER_CONFLICT')
    const next = resolveWorldCharacter(worldId, card, { ...overrides, ...patch }, revision + 1)
    const result = this.db
      .prepare(`
      UPDATE world_characters SET overrides = ?, revision = revision + 1
      WHERE world_id = ? AND character_id = ? AND revision = ?
    `)
      .run(JSON.stringify(next.overrides), worldId, characterId, revision)
    if (!result.changes) throw new Conflict('WORLD_CHARACTER_CONFLICT')
    this.hooks?.emit('cast.changed', { worldId, characterId, change: 'updated' })
    return next
  }

  reset(worldId: number, characterId: string, expected?: number) {
    const revision = expected ?? this.read(worldId, characterId).revision
    const result = this.db
      .prepare(`
      UPDATE world_characters SET overrides = '{}', revision = revision + 1
      WHERE world_id = ? AND character_id = ? AND revision=?
    `)
      .run(worldId, characterId, revision)
    if (!result.changes) throw new Conflict('WORLD_CHARACTER_CONFLICT')
    this.hooks?.emit('cast.changed', { worldId, characterId, change: 'reset' })
  }
}
