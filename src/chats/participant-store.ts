import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { readCharacterData } from '../characters/store.ts'
import { Conflict, DomainError } from '../i18n/index.ts'
import type { WorldCharacterStore } from '../worlds/cast.ts'
import { applyOverrides } from '../worlds/overrides.ts'
import { DEFAULT_WORLD_ID } from '../worlds/world.ts'
import { type Roster, validateRoster } from './group.ts'
import type { ChatParticipant, ParticipantChange, Speakers } from './participant.ts'
import type { ChatCursor } from './store.ts'

// Resolve names and avatars from chat, world, then card. An explicit null avatar stops fallback.
export const memberFace = `
  coalesce(json_extract(p.overrides,'$.name'),json_extract(w.overrides,'$.name'),a.name) AS name,
  CASE WHEN json_type(p.overrides,'$.avatar') IS NOT NULL THEN json_extract(p.overrides,'$.avatar')
    WHEN json_type(w.overrides,'$.avatar') IS NOT NULL THEN json_extract(w.overrides,'$.avatar')
    ELSE a.avatar END AS avatar`

export const joinMembers = `
  FROM chat_participants p JOIN chats c ON c.id=p.chat_id
  JOIN characters a INDEXED BY character_profile ON a.id=p.character_id
  LEFT JOIN world_characters w ON w.world_id=c.world_id AND w.character_id=p.character_id
  WHERE p.chat_id=$chat AND c.world_id=$world`

export class ParticipantStore {
  private db: DatabaseSync
  private cast: WorldCharacterStore
  private profiles = new Map<string, { version: number; definition: string }>()

  constructor(db: DatabaseSync, cast: WorldCharacterStore) {
    this.db = db
    this.cast = cast
  }

  summary(chat: ChatCursor) {
    return this.db
      .prepare(`SELECT p.id,p.character_id,p.controller,p.muted,${memberFace}
      ${joinMembers} ORDER BY p.position,p.rowid`)
      .all({ chat: chat.id, world: chat.worldId })
      .map((row) => ({
        id: String(row.id),
        characterId: String(row.character_id),
        chatId: chat.id,
        controller: row.controller,
        muted: Boolean(row.muted),
        data: { name: String(row.name), avatar: row.avatar === null ? null : String(row.avatar) },
      }))
  }

  get(chat: ChatCursor, id: string) {
    const member = this.list(chat, false, id)[0]
    if (!member) throw new DomainError('PARTICIPANT_NOT_FOUND')
    return member
  }

  list(chat: ChatCursor, activeOnly = false, id?: string): ChatParticipant[] {
    // Cache only base profiles by card revision. World and chat overrides are always read afresh.
    // SQLite skips decoding the embedded book on hits, without an extra query per participant.
    const versions = Object.fromEntries(Array.from(this.profiles, ([key, item]) => [key, item.version]))
    const rows = this.db
      .prepare(`
      SELECT p.*,a.name,a.avatar,a.updated_at,w.overrides AS world_overrides,
        CASE WHEN (a.id,a.updated_at) NOT IN (SELECT key,value FROM json_each($versions))
          THEN json_remove(a.definition,'$.characterBook') END AS definition
      ${joinMembers} AND ($active=0 OR p.controller IS NOT NULL) AND ($id IS NULL OR p.id=$id)
      ORDER BY p.position,p.rowid`)
      .all({
        chat: chat.id,
        world: chat.worldId,
        active: Number(activeOnly),
        id: id ?? null,
        versions: JSON.stringify(versions),
      })
    const profiles: typeof this.profiles = new Map()
    let remaining = 512 * 1024
    const members = rows.map((row): ChatParticipant => {
      const key = String(row.character_id)
      const definition = row.definition === null ? this.profiles.get(key)!.definition : String(row.definition)
      const original = readCharacterData({ name: row.name, avatar: row.avatar, definition })
      if (definition.length <= remaining) {
        profiles.set(key, { version: Number(row.updated_at), definition })
        remaining -= definition.length
      }
      if (chat.worldId !== DEFAULT_WORLD_ID && row.world_overrides === null)
        throw new DomainError('WORLD_CHARACTER_REQUIRED')
      const base =
        row.world_overrides === null ? original : applyOverrides(original, JSON.parse(String(row.world_overrides))).data
      return {
        id: String(row.id),
        chatId: chat.id,
        characterId: String(row.character_id),
        controller: row.controller === 'human' || row.controller === 'ai' ? row.controller : null,
        muted: Boolean(row.muted),
        ...applyOverrides(base, JSON.parse(String(row.overrides))),
      }
    })
    if (!this.db.isTransaction) this.profiles = profiles
    return members
  }

  setRoster(chat: ChatCursor, roster: Roster) {
    validateRoster(roster)
    const previous = new Set(
      this.db
        .prepare('SELECT character_id FROM chat_participants WHERE chat_id=? AND controller IS NOT NULL')
        .all(chat.id)
        .map((row) => String(row.character_id)),
    )
    this.db.prepare('UPDATE chat_participants SET controller = NULL, muted = 0 WHERE chat_id = ?').run(chat.id)
    const upsert = this.db.prepare(`
      INSERT INTO chat_participants(id, chat_id, character_id, controller, position, muted) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(chat_id, character_id) DO UPDATE SET
        controller = excluded.controller, position = excluded.position, muted = excluded.muted
    `)
    for (const [i, id] of [roster.player, ...roster.actors].entries()) {
      if (id === null) continue
      this.cast.get(chat.worldId, id)
      if (
        !previous.has(id) &&
        this.db.prepare('SELECT archived_at FROM characters WHERE id = ?').get(id)?.archived_at !== null
      ) {
        throw new DomainError('CHARACTER_ARCHIVED')
      }
      upsert.run(randomUUID(), chat.id, id, i === 0 ? 'human' : 'ai', i, Number(roster.muted.includes(id)))
    }
    // Remember group status even after members leave so deleting a card cannot remove a former group as a direct chat.
    const becameGroup =
      roster.actors.length > 1 &&
      !!this.db.prepare('INSERT INTO group_chats(chat_id) VALUES(?) ON CONFLICT DO NOTHING').run(chat.id).changes
    return { becameGroup }
  }

  // ChatStore commits the participant change and the chat revision in one transaction.
  change(chat: ChatCursor, change: ParticipantChange) {
    if (change.type === 'select') {
      const { controller, characterId } = change
      if (characterId !== null) this.cast.get(chat.worldId, characterId)
      this.db
        .prepare('UPDATE chat_participants SET controller = NULL WHERE chat_id = ? AND controller = ?')
        .run(chat.id, controller)
      if (characterId === null) return
      this.db
        .prepare(`
        INSERT INTO chat_participants(id, chat_id, character_id, controller) VALUES (?, ?, ?, ?)
        ON CONFLICT(chat_id, character_id) DO UPDATE SET controller = excluded.controller, muted = 0
      `)
        .run(randomUUID(), chat.id, characterId, controller)
      return
    }

    const member = this.get(chat, change.participantId)
    let overrides = {}
    if (change.type === 'edit') {
      const patch = applyOverrides(member.data, change.patch)
      overrides = { ...member.overrides, ...patch.overrides }
    }
    this.db
      .prepare('UPDATE chat_participants SET overrides = ? WHERE id = ? AND chat_id = ?')
      .run(JSON.stringify(overrides), member.id, chat.id)
  }

  speakers(chat: ChatCursor, retryId?: number, people = this.list(chat, retryId === undefined)): Speakers {
    const current = this.db
      .prepare('SELECT revision FROM chats WHERE id = ? AND world_id = ?')
      .get(chat.id, chat.worldId)
    if (current?.revision !== chat.revision) throw new Conflict('CHAT_REOPEN_REQUIRED')
    if (retryId === undefined) {
      return {
        user: people.find((p) => p.controller === 'human'),
        assistant: people.find((p) => p.controller === 'ai'),
      }
    }

    // Use the original speakers for regeneration even if the current roster has changed.
    const row = this.db
      .prepare(`
      SELECT CASE WHEN q.role = 'user' THEN q.speaker_id ELSE (
        WITH RECURSIVE earlier(id) AS (
          SELECT q.parent_id UNION ALL
          SELECT m.parent_id FROM earlier JOIN messages m ON m.id = earlier.id WHERE m.role != 'user'
        ) SELECT m.speaker_id FROM earlier JOIN messages m ON m.id = earlier.id WHERE m.role = 'user' LIMIT 1
      ) END AS human, a.speaker_id AS ai
      FROM messages a JOIN messages q ON q.id = a.parent_id
      WHERE a.chat_id = ? AND a.id = ? AND a.role = 'assistant'
    `)
      .get(chat.id, retryId)
    if (!row) throw new DomainError('REPLY_NOT_FOUND')
    const assistant = people.find((p) => p.id === row.ai)
    if (row.ai !== null && !assistant) throw new DomainError('SPEAKER_UNAVAILABLE')
    if (assistant?.controller === 'human') throw new DomainError('SPEAKER_PLAYER_CONTROLLED')
    return { user: people.find((p) => p.id === row.human), assistant }
  }
}
