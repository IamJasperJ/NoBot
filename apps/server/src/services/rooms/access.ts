import type { RoomRole } from '@nobot/shared'
import { and, eq } from 'drizzle-orm'
import { db } from '../../db/client'
import { characters, groupMembers } from '../../db/schema'
import { systemDatabase as system } from '../../db/system-client'
import { roomMembers, rooms, users } from '../../db/system-schema'
import { HttpError } from '../../errors'
import { t } from '../../i18n'
import { currentUser, runAsUser } from '../../user-context'
import { getChatRow } from '../chat-reader'

export type Room = typeof rooms.$inferSelect
export const unavailable = () => new HttpError(404, 'NOT_FOUND', t('房间不存在或无法访问'))
export const refused = () => new HttpError(403, 'ROOM_REFUSED', t('没有权限执行此房间操作'))
export function findRoom(id: string) {
  return system().select().from(rooms).where(eq(rooms.id, id)).get()
}
export function findHostedRoom(chatId: string) {
  return system()
    .select()
    .from(rooms)
    .where(and(eq(rooms.chatId, chatId), eq(rooms.hostUserId, currentUser().id)))
    .get()
}
export function roomRow(id: string): Room {
  const room = findRoom(id)
  if (!room) throw unavailable()
  return room
}
export function membership(id: string, userId = currentUser().id) {
  const room = roomRow(id)
  const member = system()
    .select()
    .from(roomMembers)
    .where(and(eq(roomMembers.roomId, id), eq(roomMembers.userId, userId), eq(roomMembers.state, 'active')))
    .get()
  if (!member) throw unavailable()
  return { room, member }
}
export function requireRole(id: string, roles: RoomRole[]) {
  const scope = membership(id)
  if (!roles.includes(scope.member.role)) throw refused()
  return scope
}
export function asHost<T>(room: Room, fn: () => T): T {
  const host = system()
    .select()
    .from(users)
    .where(and(eq(users.id, room.hostUserId), eq(users.disabled, false)))
    .get()
  if (!host) throw unavailable()
  return runAsUser(host, fn)
}
export function members(roomId: string) {
  return system()
    .select()
    .from(roomMembers)
    .where(and(eq(roomMembers.roomId, roomId), eq(roomMembers.state, 'active')))
    .orderBy(roomMembers.joinedAt, roomMembers.userId)
    .all()
}
export function charactersForRoom(room: Room, includeMuted = true) {
  const chat = getChatRow(room.chatId)
  const ids = chat.characterId
    ? [chat.characterId]
    : db
        .select()
        .from(groupMembers)
        .where(eq(groupMembers.groupId, chat.groupId!))
        .all()
        .filter((m) => includeMuted || !m.muted)
        .map((m) => m.characterId)
  return ids.flatMap((id) => {
    const c = db.select().from(characters).where(eq(characters.id, id)).get()
    return c ? [c] : []
  })
}
export function checkWritable(room: Room, userId: string) {
  const { room: latest, member } = membership(room.id, userId)
  // 上传和代理可能跨越异步读取，旧快照不能授权写入转让前的会话。
  if (latest.chatId !== room.chatId || latest.hostUserId !== room.hostUserId) throw unavailable()
  if (member.role === 'spectator') throw new HttpError(403, 'ROOM_SPECTATOR_READ_ONLY', t('旁观者只能查看房间'))
  if (latest.status !== 'active') throw new HttpError(409, 'ROOM_PAUSED', t('房间已暂停或归档'))
  if (member.acceptedRulesVersion !== latest.rulesVersion)
    throw new HttpError(409, 'RULES_CHANGED', t('请先同意最新房间规则'))
  return member
}
