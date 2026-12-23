import { AsyncLocalStorage } from 'node:async_hooks'
import type { MessageDTO } from '@nobot/shared'
import { and, eq } from 'drizzle-orm'
import { db } from '../../db/client'
import { roomMessageIndex } from '../../db/schema'
import { systemDatabase } from '../../db/system-client'
import { roomMembers, rooms } from '../../db/system-schema'
import { t } from '../../i18n'
import { currentUser } from '../../user-context'

/** 角色卡原始 PNG 可能含私有文本，封面也统一使用无卡片数据的缩略图。 */
export function roomCover(asset: string | null) {
  return asset?.startsWith('/api/assets/avatars/') ? asset.replace(/\.png(?=\?|$)/, '.webp') : asset
}

type AudienceMessage = Pick<MessageDTO, 'meta'> & Partial<Pick<MessageDTO, 'chatId' | 'createdAt' | 'id'>>
type RoomMember = typeof roomMembers.$inferSelect
type Room = typeof rooms.$inferSelect

/** 单条事件和整页历史共用同一份可见性规则。旧消息没有序号时按加入时间判断。 */
export function visibleTo(message: AudienceMessage, viewerId: string, member?: RoomMember, room?: Room, seq?: number) {
  if (member?.role === 'spectator') {
    if (message.meta.channel === 'whisper' || (message.meta.visibility && message.meta.visibility.level !== 'public'))
      return false
    if (room?.spectatorHistory === 'since-join') {
      if (seq !== undefined ? seq <= member.joinedSeq : (message.createdAt ?? 0) < member.joinedAt) return false
    }
  }
  if (message.meta.visibility?.level === 'self') return message.meta.author?.userId === viewerId
  return (
    !message.meta.visibility ||
    message.meta.visibility.level === 'public' ||
    message.meta.visibility.userIds.includes(viewerId)
  )
}

/** 私密内容以消息受众为准，房主身份不能绕过作者和收件人的限制。 */
export function canReadMessage(message: AudienceMessage, viewerId: string, _hostId?: string) {
  if (!message.chatId) return visibleTo(message, viewerId)
  const room = systemDatabase().select().from(rooms).where(eq(rooms.chatId, message.chatId)).get()
  if (!room) return visibleTo(message, viewerId)
  const member = systemDatabase()
    .select()
    .from(roomMembers)
    .where(and(eq(roomMembers.roomId, room.id), eq(roomMembers.userId, viewerId)))
    .get()
  const seq =
    member?.role === 'spectator' && room.spectatorHistory === 'since-join' && message.id
      ? db
          .select({ seq: roomMessageIndex.seq })
          .from(roomMessageIndex)
          .where(and(eq(roomMessageIndex.roomId, room.id), eq(roomMessageIndex.messageId, message.id)))
          .get()?.seq
      : undefined
  return visibleTo(message, viewerId, member, room, seq)
}

export function roomMessage(message: MessageDTO, viewerId?: string, hostId?: string): MessageDTO {
  const readable = !viewerId || !hostId || canReadMessage(message, viewerId, hostId)
  const owner =
    readable && viewerId && message.meta.edits && message.chatId
      ? systemDatabase().select().from(rooms).where(eq(rooms.chatId, message.chatId)).get()?.hostUserId
      : undefined
  return projectMessage(message, readable, viewerId, owner)
}

function projectMessage(message: MessageDTO, readable: boolean, viewerId?: string, owner?: string): MessageDTO {
  if (!readable) {
    // 保留消息树节点和分页游标，清掉所有可能携带私密内容的元数据。
    const blindAuthor = message.meta.visibility?.level === 'blind' && message.meta.author?.userId === viewerId
    return {
      ...message,
      content: blindAuthor ? t('已掷骰，结果隐藏') : '',
      speakerId: null,
      meta: { hidden: { reason: message.meta.channel === 'whisper' ? 'whisper' : 'blind' } },
    }
  }
  const { logId: _logId, lore: _lore, edits, ...meta } = message.meta
  // 修订只给作者和房主；主持也不能借管理权限阅读他人的旧私信。
  const canReadEdits = viewerId && (viewerId === message.meta.author?.userId || viewerId === owner)
  return { ...message, meta: { ...meta, ...(canReadEdits && edits ? { edits } : {}) } }
}

/** 旁观者的父节点和引用只能指向可见消息，分页前先重建这条路径。 */
export function projectRoomHistory(path: readonly MessageDTO[], room: Room, member: RoomMember) {
  const spectator = member.role === 'spectator'
  // 只在受加入时间限制时读取序号，避免每条消息都跨库查询成员和房间。
  const sequences = new Map<string, number>()
  if (spectator && room.spectatorHistory === 'since-join') {
    const entries = db
      .select({ id: roomMessageIndex.messageId, seq: roomMessageIndex.seq })
      .from(roomMessageIndex)
      .where(eq(roomMessageIndex.roomId, room.id))
      .all()
    for (const entry of entries) sequences.set(entry.id, entry.seq)
  }
  const visible: MessageDTO[] = []
  for (const message of path) {
    if (message.chatId !== room.chatId) continue
    const readable = visibleTo(message, member.userId, member, room, sequences.get(message.id))
    if (spectator && !readable) continue
    visible.push(projectMessage(message, readable, member.userId, room.hostUserId))
  }
  if (spectator) {
    const ids = new Set(visible.map((message) => message.id))
    for (const [i, message] of visible.entries()) {
      message.parentId = visible[i - 1]?.id ?? null
      if (message.meta.replyTo && !ids.has(message.meta.replyTo)) delete message.meta.replyTo
    }
  }
  return visible
}

/** 持久事件和临时增量采用同一裁剪，避免刷新页面与实时接收的权限不同。 */
export function roomPayload(payload: Record<string, unknown>, viewerId?: string, hostId?: string) {
  const result = { ...payload }
  for (const key of ['message', 'assistantMessage', 'userMessage']) {
    const value = result[key]
    if (value && typeof value === 'object' && 'meta' in value && 'chatId' in value)
      result[key] = roomMessage(value as MessageDTO, viewerId, hostId)
  }
  return result
}

// 转入房主数据库后仍保留实际阅读者，供普通接口和扩展的输出检查使用。
const viewers = new AsyncLocalStorage<string>()
export function asRoomViewer<T>(viewerId: string, fn: () => T): T {
  return viewers.run(viewerId, fn)
}
export function readableMessage(message: MessageDTO): MessageDTO {
  const viewerId = viewers.getStore() ?? currentUser().id
  const room = systemDatabase().select().from(rooms).where(eq(rooms.chatId, message.chatId)).get()
  if (room) return roomMessage(message, viewerId, room.hostUserId)
  // 房间关闭或历史被复制后，消息自身的可见范围仍然有效。
  return canReadMessage({ meta: message.meta }, viewerId) ? message : roomMessage(message, viewerId, viewerId)
}
