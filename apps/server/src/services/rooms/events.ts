import { and, eq, lt, sql } from 'drizzle-orm'
import { db } from '../../db/client'
import { messages, roomEvents, roomMessageIndex } from '../../db/schema'
import { systemDatabase as system } from '../../db/system-client'
import { currentPaths } from '../../user-context'
import { loadMessage } from '../chat-reader'
import { liveHub } from '../live/hub'
import { logError } from '../logs'
import { asHost, findRoom, members, membership, type Room, roomRow } from './access'
import { canReadMessage, roomPayload } from './dto'

export function event(room: Room, type: string, actorId: string, payload: Record<string, unknown>, entityId?: string) {
  const seq =
    db
      .select({ n: sql<number>`coalesce(max(${roomEvents.seq}), 0)` })
      .from(roomEvents)
      .where(eq(roomEvents.roomId, room.id))
      .get()!.n + 1
  const data = {
    roomId: room.id,
    seq,
    type,
    actorId,
    entityId: entityId ?? null,
    payload,
    createdAt: Date.now(),
  }
  db.insert(roomEvents).values(data).run()
  if (entityId && (type === 'room.message' || type === 'room.generation') && payload.message) {
    db.insert(roomMessageIndex).values({ roomId: room.id, messageId: entityId, seq }).onConflictDoNothing().run()
  }
  db.delete(roomEvents)
    .where(and(eq(roomEvents.roomId, room.id), lt(roomEvents.seq, seq - 1999)))
    .run()
  return data
}
export function projectRoomEvent(data: ReturnType<typeof event>, viewerId: string, room = roomRow(data.roomId)) {
  return asHost(room, () => {
    if (data.type === 'room.asset' && data.entityId) {
      const message = db.select().from(messages).where(eq(messages.id, data.entityId)).get()
      if (message && !canReadMessage(message, viewerId, room.hostUserId)) return { ...data, payload: {} }
    }
    if (data.type.startsWith('room.character.') && !['room.character.withdrawn'].includes(data.type))
      return { ...data, payload: {} }
    const payload = { ...data.payload }
    // 重放旧事件也按最新修订投影，撤回后不能通过旧游标取回正文。
    for (const key of ['message', 'assistantMessage', 'userMessage']) {
      const value = payload[key]
      if (value && typeof value === 'object' && 'id' in value && typeof value.id === 'string') {
        const latest = db.select().from(messages).where(eq(messages.id, value.id)).get()
        if (
          latest &&
          latest.chatId === room.chatId &&
          (latest.meta.version ?? 1) >
            ('meta' in value &&
            value.meta &&
            typeof value.meta === 'object' &&
            'version' in value.meta &&
            typeof value.meta.version === 'number'
              ? value.meta.version
              : 1)
        )
          payload[key] = loadMessage(latest.id)
      }
    }
    const viewer = membership(room.id, viewerId).member
    if (viewer.role === 'spectator') {
      const message = payload.message ?? payload.assistantMessage
      if (
        ['room.round', 'room.initiative', 'room.turn', 'room.typing', 'room.suggestion'].includes(data.type) ||
        data.seq <= (room.spectatorHistory === 'since-join' ? viewer.joinedSeq : -1) ||
        (message &&
          typeof message === 'object' &&
          'meta' in message &&
          !canReadMessage(message as typeof messages.$inferSelect, viewerId))
      )
        return { ...data, type: 'room.cursor', entityId: null, payload: {} }
    }
    return { ...data, payload: roomPayload(payload, viewerId, room.hostUserId) }
  })
}
const channelListeners = new Set<(data: ReturnType<typeof event>) => void>()
/** 渠道订阅收到原事件后必须逐成员调用 projectRoomEvent；不能直接公开 payload。 */
export function subscribeRoomEvents(listener: (data: ReturnType<typeof event>) => void) {
  channelListeners.add(listener)
  return () => channelListeners.delete(listener)
}
export function publish(data: ReturnType<typeof event>) {
  const room = findRoom(data.roomId)
  if (!room) return
  for (const listener of channelListeners) {
    try {
      listener(data)
    } catch {
      /* 渠道故障不能阻断网页房间广播。 */
    }
  }
  const topic = `room:${data.roomId}`
  for (const member of members(data.roomId)) {
    const projected = projectRoomEvent(data, member.userId, room)
    liveHub.publishToTopic(
      topic,
      {
        type: projected.type,
        topic,
        data: projected,
      },
      (userId) => userId === member.userId,
    )
  }
}
export function changed(room: Room, type: string, actor: string, payload: Record<string, unknown>) {
  asHost(room, () => publish(db.transaction(() => event(room, type, actor, payload))))
}
/** 系统目录和房主事件通过同一个 SQLite 连接提交，避免 ACL 已变而事件未写入。 */
export function directoryChange<T>(
  room: Room,
  actorId: string,
  type: string,
  payload: Record<string, unknown>,
  change: () => T,
): T {
  const file = asHost(room, () => currentPaths().db)
  const sqlite = system().$client
  sqlite.query('ATTACH DATABASE ? AS room_story').run(file)
  let data: ReturnType<typeof event> | undefined
  try {
    const result = system().transaction(
      () => {
        const result = change()
        const seq = sqlite
          .query<{ n: number }, [string]>(
            'SELECT coalesce(max(seq), 0) + 1 AS n FROM room_story.room_events WHERE room_id = ?',
          )
          .get(room.id)!.n
        data = { roomId: room.id, seq, type, actorId, entityId: null, payload, createdAt: Date.now() }
        sqlite
          .query(
            'INSERT INTO room_story.room_events (room_id, seq, type, actor_id, payload, created_at) VALUES (?, ?, ?, ?, ?, ?)',
          )
          .run(room.id, seq, type, actorId, JSON.stringify(payload), data.createdAt)
        sqlite.query('DELETE FROM room_story.room_events WHERE room_id = ? AND seq < ?').run(room.id, seq - 1999)
        return result
      },
      { behavior: 'immediate' },
    )
    if (data) {
      try {
        publish(data)
      } catch (error) {
        logError('room committed notification', error)
      }
    }
    return result
  } finally {
    sqlite.exec('DETACH DATABASE room_story')
  }
}
