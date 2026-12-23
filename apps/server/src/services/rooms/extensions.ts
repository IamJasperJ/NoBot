import type { MessageDTO, RoomSessionDTO, roomSessionInput } from '@nobot/shared'
import { and, eq, gt, isNull, sql } from 'drizzle-orm'
import type { z } from 'zod'
import { db, getSetting, newId, sqlite } from '../../db/client'
import { roomEvents, roomMessageIndex } from '../../db/schema'
import { systemDatabase as system } from '../../db/system-client'
import { roomMembers, roomNotificationDeliveries, roomSessionRsvps, roomSessions } from '../../db/system-schema'
import { HttpError } from '../../errors'
import { t } from '../../i18n'
import { currentUser } from '../../user-context'
import { getChatRow, loadPath } from '../chat-reader'
import { notify } from '../social'
import { asHost, findRoom, members, membership, type Room, requireRole, unavailable } from './access'
import { projectRoomHistory, visibleTo } from './dto'
import { changed } from './events'

/** 去重记录与通知同事务写入，进程重启和定时器重复执行不会重发。 */
export function notifyRoom(room: Room, userId: string, type: string, key: string, actor: string | null = null) {
  const member = membership(room.id, userId).member
  if (member.notifyPreference === 'none' || (member.notifyPreference === 'mentions' && type !== 'room.mention')) return
  system().transaction(() => {
    const inserted = system()
      .insert(roomNotificationDeliveries)
      .values({ key, roomId: room.id, createdAt: Date.now() })
      .onConflictDoNothing()
      .returning()
      .get()
    if (inserted) notify(userId, type, actor, { roomId: room.id })
  })
}
export function notifyMentions(room: Room, message: MessageDTO) {
  if (!['ic', 'ooc'].includes(message.meta.channel ?? '')) return
  for (const m of members(room.id)) {
    if (m.userId === message.meta.author?.userId || !m.personaName.trim()) continue
    const escaped = m.personaName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    if (new RegExp(`@${escaped}(?=$|[\\s,.!?，。！？:：])`, 'iu').test(message.content))
      notifyRoom(room, m.userId, 'room.mention', `mention:${message.id}:${m.userId}`, message.meta.author?.userId)
  }
}
export function visibleHistory(id: string, userId = currentUser().id) {
  const { room, member } = membership(id, userId)
  return asHost(room, () => projectRoomHistory(loadPath(getChatRow(room.chatId).activeLeafId), room, member))
}
/** 只读事件主键，避免解析整批重放载荷。必须在房主上下文调用。 */
function latestEventSeq(id: string) {
  return db
    .select({ seq: sql<number>`coalesce(max(${roomEvents.seq}), 0)` })
    .from(roomEvents)
    .where(eq(roomEvents.roomId, id))
    .get()!.seq
}

export function unreadDetails(id: string) {
  const { room, member } = membership(id)
  return asHost(room, () => unreadForMember(room, member))
}

/** 复用本次请求已验证的成员；索引保留已裁剪事件和其他分支的消息，不能直接按序号计数。 */
export function unreadForMember(room: Room, member: typeof roomMembers.$inferSelect) {
  const { activeLeafId } = getChatRow(room.chatId)
  const latestSeq = latestEventSeq(room.id)
  const after =
    member.role === 'spectator' && room.spectatorHistory === 'since-join'
      ? Math.max(member.lastReadSeq, member.joinedSeq)
      : member.lastReadSeq
  const pending = db
    .select({ seq: roomMessageIndex.seq })
    .from(roomMessageIndex)
    .where(and(eq(roomMessageIndex.roomId, room.id), gt(roomMessageIndex.seq, after)))
    .limit(1)
    .get()
  if (!activeLeafId || !pending) return { count: 0, firstUnreadMessageId: null, latestSeq }

  // 路径只携带节点和深度；命中未读索引才读取元数据，省去正文、兄弟计数和完整消息对象。
  const rows = sqlite
    .query<{ id: string; seq: number; meta: string }, { leaf: string; chat: string; room: string; after: number }>(`
    WITH RECURSIVE path(id, parent_id, depth) AS (
      SELECT id, parent_id, 0 FROM messages WHERE id = $leaf AND chat_id = $chat
      UNION ALL
      SELECT m.id, m.parent_id, p.depth + 1 FROM path p JOIN messages m ON m.id = p.parent_id
      WHERE m.chat_id = $chat
    )
    SELECT p.id, i.seq, m.meta FROM path p
    JOIN room_message_index i ON i.room_id = $room AND i.message_id = p.id AND i.seq > $after
    JOIN messages m ON m.id = p.id
    ORDER BY p.depth DESC
  `)
    .iterate({ leaf: activeLeafId, chat: room.chatId, room: room.id, after })
  let count = 0
  let firstUnreadMessageId: string | null = null
  for (const row of rows) {
    const meta: MessageDTO['meta'] = JSON.parse(row.meta)
    if (
      meta.hidden ||
      meta.author?.userId === member.userId ||
      !visibleTo({ meta }, member.userId, member, room, row.seq)
    )
      continue
    firstUnreadMessageId ??= row.id
    count++
  }
  return { count, firstUnreadMessageId, latestSeq }
}

export function markRead(id: string, seq: number) {
  const { room, member } = membership(id)
  const latest = asHost(room, () => latestEventSeq(id))
  const target = Math.min(seq, latest)
  if (target <= member.lastReadSeq) return
  system()
    .update(roomMembers)
    .set({ lastReadSeq: sql`max(${roomMembers.lastReadSeq}, ${target})` })
    .where(and(eq(roomMembers.roomId, id), eq(roomMembers.userId, member.userId)))
    .run()
}
export function setNotify(id: string, notifyPreference: 'all' | 'mentions' | 'none') {
  const { member } = membership(id)
  system()
    .update(roomMembers)
    .set({ notifyPreference })
    .where(and(eq(roomMembers.roomId, id), eq(roomMembers.userId, member.userId)))
    .run()
  return { notifyPreference }
}
export function exportRoom(id: string, format: 'markdown' | 'json', now = Date.now()) {
  const { room, member } = membership(id)
  const recent = asHost(room, () =>
    db
      .select()
      .from(roomEvents)
      .where(
        and(
          eq(roomEvents.roomId, id),
          eq(roomEvents.type, 'room.export'),
          eq(roomEvents.actorId, member.userId),
          gt(roomEvents.createdAt, now - 60000),
        ),
      )
      .orderBy(sql`${roomEvents.seq} desc`)
      .all(),
  )
  if (recent.length >= 3) {
    const resetAt = recent[2]!.createdAt + 60000
    throw new HttpError(429, 'RATE_LIMITED', t('导出过于频繁，请稍后重试'), {
      retryAfter: Math.max(1, Math.ceil((resetAt - now) / 1000)),
      resetAt,
    })
  }
  const scopeAsset = (url: string) =>
    url.startsWith('/api/assets/') ? `/api/rooms/${encodeURIComponent(id)}/scope${url.slice(4)}` : url
  const history = visibleHistory(id).map((message) => ({
    ...message,
    meta: {
      ...message.meta,
      images: message.meta.images?.map((image) => ({ ...image, url: scopeAsset(image.url) })),
      ttsCache: message.meta.ttsCache?.map((voice) => ({ ...voice, url: scopeAsset(voice.url) })),
    },
  }))
  const choices = asHost(room, () =>
    history
      .filter((m) => !m.meta.hidden && m.meta.stage?.choices?.length)
      .flatMap((m) => {
        const state = getSetting<import('@nobot/shared').RoomChoiceState>(`room.choice:${id}:${m.id}`)
        return state ? [state] : []
      }),
  )
  changed(room, 'room.export', member.userId, { format })
  if (format === 'json') return JSON.stringify({ roomId: id, messages: history, choices }, null, 2)
  return (
    history
      .map((m) => {
        if (m.meta.hidden) return ''
        const name = m.meta.author?.name ?? m.meta.name ?? m.role
        return `### ${name} · ${new Date(m.createdAt).toISOString()}\n\n${m.content}\n\n${JSON.stringify(m.meta, null, 2)}`
      })
      .filter(Boolean)
      .join('\n\n') + (choices.length ? `\n\n${JSON.stringify(choices, null, 2)}` : '')
  )
}
export function listSessions(id: string, userId = currentUser().id): RoomSessionDTO[] {
  membership(id, userId)
  return system()
    .select()
    .from(roomSessions)
    .where(eq(roomSessions.roomId, id))
    .orderBy(roomSessions.startsAt)
    .all()
    .map(({ remindedAt: _, ...s }) => ({
      ...s,
      myRsvp:
        system()
          .select()
          .from(roomSessionRsvps)
          .where(and(eq(roomSessionRsvps.sessionId, s.id), eq(roomSessionRsvps.userId, userId)))
          .get()?.response ?? null,
    }))
}
/** 房间列表只需要下一场排期及当前成员的回执。 */
export function nextSession(member: typeof roomMembers.$inferSelect): RoomSessionDTO | null {
  const row = system()
    .select({ session: roomSessions, myRsvp: roomSessionRsvps.response })
    .from(roomSessions)
    .leftJoin(
      roomSessionRsvps,
      and(eq(roomSessionRsvps.sessionId, roomSessions.id), eq(roomSessionRsvps.userId, member.userId)),
    )
    .where(
      and(
        eq(roomSessions.roomId, member.roomId),
        isNull(roomSessions.cancelledAt),
        gt(roomSessions.startsAt, Date.now()),
      ),
    )
    .orderBy(roomSessions.startsAt)
    .limit(1)
    .get()
  if (!row) return null
  const { remindedAt: _, ...session } = row.session
  return { ...session, myRsvp: row.myRsvp }
}
export function saveSession(id: string, input: z.infer<typeof roomSessionInput>, sessionId?: string) {
  const { room } = requireRole(id, ['owner', 'gm'])
  const actor = currentUser().id
  const previous = sessionId
    ? system()
        .select()
        .from(roomSessions)
        .where(and(eq(roomSessions.id, sessionId), eq(roomSessions.roomId, id)))
        .get()
    : undefined
  if (sessionId && !previous) throw unavailable()
  const now = Date.now()
  if ((!previous || previous.startsAt !== input.startsAt) && input.startsAt < now - 300000)
    throw new HttpError(400, 'SESSION_IN_PAST', t('预约开始时间不能早于当前时间五分钟'))
  if (!Number.isFinite(input.startsAt) || input.startsAt > now + 2 * 366 * 86400000)
    throw new HttpError(400, 'SESSION_TOO_FAR', t('预约开始时间不能超过未来两年'))
  const session = sessionId
    ? system()
        .update(roomSessions)
        .set({ ...input, remindedAt: null })
        .where(eq(roomSessions.id, sessionId))
        .returning()
        .get()!
    : system()
        .insert(roomSessions)
        .values({ ...input, id: newId(), roomId: id, createdBy: actor })
        .returning()
        .get()
  if (!sessionId)
    for (const m of members(id))
      notifyRoom(room, m.userId, 'room.session.created', `session-created:${session.id}:${m.userId}`, actor)
  changed(room, 'room.session', actor, { sessionId: session.id })
  resumeExtensions(room)
  return listSessions(id).find((s) => s.id === session.id)!
}
export function cancelSession(id: string, sessionId: string) {
  const { room } = requireRole(id, ['owner', 'gm'])
  system()
    .update(roomSessions)
    .set({ cancelledAt: Date.now() })
    .where(and(eq(roomSessions.roomId, id), eq(roomSessions.id, sessionId)))
    .run()
  changed(room, 'room.session', currentUser().id, { sessionId })
  resumeExtensions(room)
}
export function rsvp(id: string, sessionId: string, response: 'yes' | 'maybe' | 'no') {
  const { room, member } = membership(id)
  if (!listSessions(id).some((s) => s.id === sessionId && s.cancelledAt === null)) throw unavailable()
  system()
    .insert(roomSessionRsvps)
    .values({ sessionId, userId: member.userId, response })
    .onConflictDoUpdate({ target: [roomSessionRsvps.sessionId, roomSessionRsvps.userId], set: { response } })
    .run()
  changed(room, 'room.session', member.userId, { sessionId })
}
const timers = new Map<string, ReturnType<typeof setTimeout>>()
/** 启动时重新扫描系统库；持久提醒标记和去重键才是事实来源，定时器只是唤醒器。 */
export function resumeExtensions(room: Room, now = Date.now()) {
  clearTimeout(timers.get(room.id))
  const pending = system()
    .select()
    .from(roomSessions)
    .where(eq(roomSessions.roomId, room.id))
    .all()
    .filter((s) => !s.cancelledAt && !s.remindedAt && s.startsAt > now)
  for (const s of pending.filter((s) => s.startsAt - 1800000 <= now)) {
    system().transaction(() => {
      for (const r of system().select().from(roomSessionRsvps).where(eq(roomSessionRsvps.sessionId, s.id)).all()) {
        if (r.response !== 'no' && members(room.id).some((m) => m.userId === r.userId))
          notifyRoom(room, r.userId, 'room.session.starting', `session-starting:${s.id}:${s.startsAt}:${r.userId}`)
      }
      system().update(roomSessions).set({ remindedAt: now }).where(eq(roomSessions.id, s.id)).run()
    })
  }
  const future = pending.filter((s) => s.startsAt - 1800000 > now)
  if (future.length) {
    const timer = setTimeout(
      () => {
        try {
          const latest = findRoom(room.id)
          if (latest) resumeExtensions(latest)
        } catch {
          /* 房间已删除时不再恢复。 */
        }
      },
      Math.min(2147483647, Math.max(1, Math.min(...future.map((s) => s.startsAt - 1800000)) - now)),
    )
    timer.unref()
    timers.set(room.id, timer)
  }
}
