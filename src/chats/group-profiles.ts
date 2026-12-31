import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { groupGeneration, replyModes } from '../../shared/group.ts'
import { imagePrefix, imageUrl } from '../../shared/images.ts'
import { candidateIds, candidates, saveCandidates } from '../characters/persona-candidates.ts'
import { Conflict, DomainError } from '../i18n/index.ts'
import { transaction } from '../storage/database.ts'
import { DEFAULT_WORLD_ID } from '../worlds/world.ts'
import { validateRoster } from './group.ts'
import type { ChatCursor } from './store.ts'

export const groupInput = z.strictObject({
  avatar: imageUrl.nullable().default(null),
  favorite: z.boolean().default(false),
  tags: z
    .array(z.string().trim().min(1).max(120))
    .max(100)
    .default([])
    .transform((tags) => [...new Set(tags)]),
  player: z.string().uuid().nullable().optional(),
  candidates: candidateIds.default([]),
  scene: z.string().max(40000).default(''),
  generation: groupGeneration.prefault({}),
  name: z.string().trim().min(1).max(120),
  description: z.string().max(4000).default(''),
  mode: z.enum(replyModes).default('natural'),
  allowSelfReplies: z.boolean().default(false),
  actors: z.array(z.string().uuid()).max(12),
  muted: z.array(z.string().uuid()).max(12).default([]),
})
export type GroupInput = z.infer<typeof groupInput>

export class GroupProfiles {
  private readonly db: DatabaseSync

  constructor(db: DatabaseSync) {
    this.db = db
  }

  // The library reads no card definitions or chat paths. Counts are indexed by group.
  list(world: number, query: { q?: string; after?: string; limit: number; favorite?: boolean }) {
    const anchor =
      query.after &&
      this.db.prepare('SELECT updated_at FROM group_profiles WHERE world_id=? AND id=?').get(world, query.after)
    if (query.after && !anchor) throw new DomainError('STALE_LIST')
    return this.db
      .prepare(`SELECT g.id,g.name,d.avatar_id,d.favorite,d.tags,
      (SELECT json_group_array(character_id ORDER BY position) FROM group_members WHERE group_id=g.id) AS member_ids,
      (SELECT count(*) FROM group_sessions WHERE group_id=g.id) AS chats
      FROM group_profiles g LEFT JOIN group_details d ON d.group_id=g.id
      WHERE world_id=$world AND ($favorites=0 OR d.favorite=1)
      AND ($q='' OR instr(lower(g.name),lower($q))>0 OR EXISTS(
        SELECT 1 FROM json_each(d.tags) WHERE instr(lower(value),lower($q))>0))
      AND ($after IS NULL OR (g.updated_at,g.id)<($at,$after))
      ORDER BY g.updated_at DESC,g.id DESC LIMIT $limit`)
      .all({
        world,
        favorites: Number(query.favorite ?? false),
        q: query.q ?? '',
        after: query.after ?? null,
        at: anchor ? anchor.updated_at! : null,
        limit: query.limit,
      })
      .map((r) => {
        const actors = JSON.parse(String(r.member_ids)) as string[]
        return {
          id: String(r.id),
          name: String(r.name),
          members: actors.length,
          actors,
          chats: Number(r.chats),
          favorite: !!r.favorite,
          tags: JSON.parse(String(r.tags ?? '[]')) as string[],
          avatar: r.avatar_id ? imagePrefix + String(r.avatar_id) : null,
        }
      })
  }

  current(chat: ChatCursor) {
    const row = this.db
      .prepare(`SELECT g.id,g.name FROM group_sessions s JOIN group_profiles g ON s.group_id=g.id
      WHERE s.chat_id=? AND s.world_id=?`)
      .get(chat.id, chat.worldId)
    return row ? { id: String(row.id), name: String(row.name) } : null
  }

  get(world: number, id: string, revision?: number) {
    const row = this.db
      .prepare(`SELECT g.*, d.*, p.archived_at AS inactive_player FROM group_profiles g
      LEFT JOIN group_details d ON g.id=d.group_id LEFT JOIN characters p ON p.id=d.player_id
      WHERE g.world_id=? AND g.id=?`)
      .get(world, id)
    if (!row) throw new DomainError('GROUP_MISSING')
    if (revision !== undefined && revision !== row.revision) throw new Conflict('GROUP_CONFLICT')
    const members = this.db
      .prepare(`SELECT m.character_id,m.muted,c.name,c.archived_at
        FROM group_members m JOIN characters c ON c.id=m.character_id WHERE m.group_id=? ORDER BY m.position`)
      .all(id)
    const actors = members.map((m) => String(m.character_id))
    const muted = members.filter((m) => m.muted).map((m) => String(m.character_id))
    return {
      ...groupInput.parse({
        avatar: row.avatar_id ? imagePrefix + String(row.avatar_id) : null,
        favorite: !!row.favorite,
        tags: JSON.parse(String(row.tags ?? '[]')),
        candidates: candidates(this.db, world, { group: id }),
        player: row.use_default === 0 ? row.player_id : undefined,
        scene: row.scene ?? '',
        generation: JSON.parse(String(row.generation ?? '{}')),
        name: row.name,
        description: row.description,
        mode: row.mode,
        allowSelfReplies: !!row.self_replies,
        actors,
        muted,
      }),
      id,
      revision: Number(row.revision),
      playerUnavailable: row.inactive_player != null,
      unavailable: members
        .filter((m) => m.archived_at !== null)
        .map((m) => ({ id: String(m.character_id), name: String(m.name) })),
    }
  }

  save(world: number, data: z.input<typeof groupInput>, edit?: { id: string; revision: number }) {
    const profile = groupInput.parse(data)
    const { actors, muted, name, description, mode, allowSelfReplies } = profile
    if (actors.length < 2) throw new DomainError('GROUP_TOO_SMALL')
    validateRoster({ player: profile.player ?? null, actors, muted })
    return transaction(this.db, () => {
      const roster = profile.player ? [...actors, profile.player] : actors
      const available = this.db
        .prepare(`SELECT count(*) AS n FROM characters c WHERE archived_at IS NULL
        AND c.id IN (SELECT value FROM json_each($actors))
        AND ($world=$default OR EXISTS(SELECT 1 FROM world_characters WHERE character_id=c.id AND world_id=$world))`)
        .get({ world, default: DEFAULT_WORLD_ID, actors: JSON.stringify(roster) })
      if (available?.n !== roster.length) throw new DomainError('GROUP_ACTOR_UNAVAILABLE')
      const avatarId = profile.avatar?.slice(imagePrefix.length) ?? null
      if (avatarId && !this.db.prepare('SELECT 1 FROM images WHERE id=?').get(avatarId))
        throw new DomainError('AVATAR_NOT_FOUND')
      const id = edit?.id ?? randomUUID()
      const settings = [name, description, mode, Number(allowSelfReplies), Date.now(), world, id]
      if (edit) {
        const result = this.db
          .prepare(`UPDATE group_profiles SET name=?,description=?,mode=?,self_replies=?,
          updated_at=max(updated_at+1,?),revision=revision+1 WHERE world_id=? AND id=? AND revision=?`)
          .run(...settings, edit.revision)
        if (!result.changes) throw new Conflict('GROUP_CONFLICT')
        this.db.prepare('DELETE FROM group_members WHERE group_id=?').run(id)
      } else {
        this.db
          .prepare(`INSERT INTO group_profiles(name,description,mode,self_replies,updated_at,world_id,id,revision)
          VALUES(?,?,?,?,?,?,?,1)`)
          .run(...settings)
      }
      this.db
        .prepare(`INSERT INTO group_details(group_id,avatar_id,favorite,tags,player_id,use_default,scene,generation)
        VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(group_id) DO UPDATE SET avatar_id=excluded.avatar_id,
        favorite=excluded.favorite,tags=excluded.tags,player_id=excluded.player_id,use_default=excluded.use_default,
        scene=excluded.scene,generation=excluded.generation`)
        .run(
          id,
          avatarId,
          Number(profile.favorite),
          JSON.stringify(profile.tags),
          profile.player ?? null,
          Number(profile.player === undefined),
          profile.scene,
          JSON.stringify(profile.generation),
        )
      saveCandidates(this.db, world, { group: id }, profile.candidates, actors, profile.player)
      const insert = this.db.prepare('INSERT INTO group_members(group_id,character_id,position,muted) VALUES(?,?,?,?)')
      for (const [i, actor] of actors.entries()) insert.run(id, actor, i, Number(muted.includes(actor)))
      return this.get(world, id)
    })
  }

  attach(chat: ChatCursor, id: string) {
    this.db
      .prepare('INSERT INTO group_sessions(chat_id,world_id,group_id) VALUES(?,?,?)')
      .run(chat.id, chat.worldId, id)
  }

  remove(world: number, id: string, revision: number) {
    const result = this.db
      .prepare('DELETE FROM group_profiles WHERE world_id=? AND id=? AND revision=?')
      .run(world, id, revision)
    if (!result.changes) throw new Conflict('GROUP_CONFLICT')
  }
}
