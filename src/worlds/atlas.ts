import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import type { ChatCursor } from '../chats/store.ts'
import type { HookBus } from '../hooks/bus.ts'
import { Conflict, DomainError } from '../i18n/index.ts'
import { DEFAULT_WORLD_ID } from './world.ts'

const position = z.number().min(0).max(100)
export const pointSchema = z.strictObject({ x: position, y: position })
export const locationSchema = pointSchema.extend({
  name: z.string().trim().min(1).max(60),
  description: z.string().trim().max(2000),
})
export const detailSchema = pointSchema.extend({
  name: z.string().trim().min(1).max(80),
  detail: z.string().trim().min(1).max(1600),
  required: z.number().int().min(0).max(1000).default(0),
})
export type LocationData = z.infer<typeof locationSchema>
export type LandmarkData = z.infer<typeof detailSchema>
export interface Location extends LocationData {
  chatId: number
  revision: number
}
export interface Landmark extends LandmarkData {
  id: number
  chatId: number
  revision: number
  discoveredAt: number | null
  remaining: number
}
export type Atlas = ReturnType<AtlasStore['view']>

export class AtlasStore {
  private readonly db: DatabaseSync
  private readonly hooks?: HookBus

  constructor(db: DatabaseSync, hooks?: HookBus) {
    this.db = db
    this.hooks = hooks
  }

  private world(worldId: number) {
    if (worldId === DEFAULT_WORLD_ID) throw new DomainError('MAP_UNAVAILABLE')
    // The map follows the world's selected chat so both views always agree.
    const row = this.db
      .prepare(`SELECT w.map_image, c.id AS current
        FROM worlds w LEFT JOIN chats c ON c.world_id=w.id AND c.selected=1
        WHERE w.id=?`)
      .get(worldId)
    if (!row) throw new DomainError('WORLD_NOT_FOUND')
    return row
  }

  private read(worldId: number, chatId: number | null) {
    const rows = this.db
      .prepare(`
      SELECT p.chat_id,coalesce(p.name,c.title) AS name,p.x,p.y,p.description,p.revision
      FROM locations p JOIN chats c ON c.id=p.chat_id
      WHERE p.world_id=? ${chatId === null ? '' : 'AND p.chat_id=?'} ORDER BY p.chat_id
    `)
      .all(worldId, ...(chatId === null ? [] : [chatId]))
    return rows.map(
      (row): Location => ({
        chatId: Number(row.chat_id),
        name: String(row.name),
        x: Number(row.x),
        y: Number(row.y),
        description: String(row.description),
        revision: Number(row.revision),
      }),
    )
  }

  get(worldId: number, chatId: number) {
    const location = this.read(worldId, chatId)[0]
    if (!location) throw new DomainError('LOCATION_NOT_FOUND')
    return location
  }

  view(worldId: number) {
    const world = this.world(worldId)
    const items = this.db
      .prepare(`SELECT l.id,l.chat_id,l.name,l.detail,l.discovered_at FROM landmarks l
      JOIN locations p ON p.chat_id=l.chat_id WHERE p.world_id=? AND l.discovered_at IS NOT NULL
      ORDER BY l.discovered_at DESC,l.id DESC`)
      .all(worldId)
      .map((row) => ({
        id: Number(row.id),
        chatId: Number(row.chat_id),
        name: String(row.name),
        detail: String(row.detail),
      }))
    return {
      image: world.map_image ? String(world.map_image) : null,
      locations: this.read(worldId, null),
      current: world.current === null ? null : Number(world.current),
      items,
    }
  }

  setImage(worldId: number, image: string | null) {
    this.world(worldId)
    if (
      image &&
      (!image.startsWith('/api/images/') || !this.db.prepare('SELECT 1 FROM images WHERE id=?').get(image.slice(12)))
    )
      throw new DomainError('MAP_IMAGE_NOT_FOUND')
    const result = this.db
      .prepare('UPDATE worlds SET map_image=? WHERE id=? AND map_image IS NOT ?')
      .run(image, worldId, image)
    if (result.changes) this.hooks?.emit('atlas.changed', { worldId, chatId: null, change: 'image' })
  }

  edit(chat: ChatCursor, input: LocationData, revision: number) {
    const data = locationSchema.parse(input)
    const result = this.db
      .prepare(`UPDATE locations SET name=?,x=?,y=?,description=?,revision=revision+1
      WHERE world_id=? AND chat_id=? AND revision=?`)
      .run(data.name, data.x, data.y, data.description, chat.worldId, chat.id, revision)
    if (!result.changes) throw new Conflict('LOCATION_CONFLICT')
    const location = this.get(chat.worldId, chat.id)
    this.hooks?.emit('atlas.changed', { worldId: chat.worldId, chatId: chat.id, change: 'location' })
    return location
  }

  points(chat: ChatCursor) {
    return this.db
      .prepare(`SELECT l.*, CASE WHEN l.discovered_at IS NULL AND l.required>0 THEN
        max(0,l.required-(SELECT count(*) FROM landmarks i JOIN locations a ON i.chat_id=a.chat_id
                        WHERE a.world_id=$world AND i.discovered_at IS NOT NULL)) ELSE 0 END AS remaining
      FROM landmarks l JOIN locations p ON p.chat_id=l.chat_id
      WHERE l.chat_id=$chat AND p.world_id=$world ORDER BY l.id`)
      .all({ chat: chat.id, world: chat.worldId })
      .map(
        (row): Landmark => ({
          id: Number(row.id),
          chatId: chat.id,
          revision: Number(row.revision),
          name: String(row.name),
          x: Number(row.x),
          y: Number(row.y),
          required: Number(row.required),
          remaining: Number(row.remaining),
          detail: String(row.detail),
          discoveredAt: row.discovered_at === null ? null : Number(row.discovered_at),
        }),
      )
  }

  writePoint(chat: ChatCursor, raw: LandmarkData, previous?: { id: number; revision: number }) {
    this.get(chat.worldId, chat.id)
    const point = detailSchema.parse(raw)
    const params = [point.name, point.x, point.y, point.detail, point.required]
    if (previous) {
      const result = this.db
        .prepare(`UPDATE landmarks SET name=?,x=?,y=?,detail=?,required=?,revision=revision+1,discovered_at=NULL
        WHERE id=? AND chat_id=? AND revision=?`)
        .run(...params, previous.id, chat.id, previous.revision)
      if (!result.changes) throw new Conflict('LANDMARK_CONFLICT')
      this.hooks?.emit('atlas.changed', {
        worldId: chat.worldId,
        chatId: chat.id,
        change: 'updated',
        landmarkId: previous.id,
      })
      return previous.id
    }
    const result = this.db
      .prepare('INSERT INTO landmarks(name,x,y,detail,required,chat_id) VALUES(?,?,?,?,?,?)')
      .run(...params, chat.id)
    const id = Number(result.lastInsertRowid)
    this.hooks?.emit('atlas.changed', { worldId: chat.worldId, chatId: chat.id, change: 'created', landmarkId: id })
    return id
  }

  removePoint(chat: ChatCursor, id: number, revision: number) {
    this.get(chat.worldId, chat.id)
    if (
      !this.db.prepare('DELETE FROM landmarks WHERE id=? AND chat_id=? AND revision=?').run(id, chat.id, revision)
        .changes
    )
      throw new Conflict('LANDMARK_CONFLICT')
    this.hooks?.emit('atlas.changed', { worldId: chat.worldId, chatId: chat.id, change: 'deleted', landmarkId: id })
  }

  observe(chat: ChatCursor, id: number) {
    const item = this.points(chat).find((p) => p.id === id)
    if (!item) throw new Conflict('LANDMARK_CONFLICT')
    if (item.remaining > 0) throw new DomainError('LANDMARK_LOCKED')
    if (item.discoveredAt === null) {
      item.discoveredAt = Date.now()
      const result = this.db
        .prepare(
          'UPDATE landmarks SET discovered_at=? WHERE id=? AND chat_id=? AND revision=? AND discovered_at IS NULL',
        )
        .run(item.discoveredAt, id, chat.id, item.revision)
      if (!result.changes) throw new Conflict('LANDMARK_CONFLICT')
      this.hooks?.emit('atlas.changed', {
        worldId: chat.worldId,
        chatId: chat.id,
        change: 'discovered',
        landmarkId: id,
      })
    }
    return item
  }
}
