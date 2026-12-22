import { and, eq, gte, sql } from 'drizzle-orm'
import { db } from '../../db/client'
import { roomUsage } from '../../db/schema'
import { HttpError } from '../../errors'
import { t } from '../../i18n'
import { liveHub } from '../live/hub'
import { asHost, type Room, requireRole } from './access'

export function usage(id: string) {
  const { room } = requireRole(id, ['owner'])
  return asHost(room, () => db.select().from(roomUsage).where(eq(roomUsage.roomId, id)).all())
}
const usageReservations = new Map<string, Set<{ userId: string }>>()
/** 转让时连同图片、语音等后台任务一起检查，避免快照之后仍有旧宿主任务提交。 */
export function hasRoomReservations(id: string) {
  return (usageReservations.get(id)?.size ?? 0) > 0
}
export function checkQuota(room: Room, userId: string, reserve = 1) {
  // 房主不受访客额度及每日房间额度限制，仍记入用量账本。
  if (room.hostUserId === userId) return
  const now = Date.now()
  const dayStart = new Date(now).setUTCHours(0, 0, 0, 0)
  const hourStart = now - 3600000
  const { dayCount, hourCount, oldest } = db
    .select({
      dayCount: sql<number>`count(*) filter (where ${roomUsage.createdAt} >= ${dayStart})`,
      hourCount: sql<number>`count(*) filter (where ${roomUsage.userId} = ${userId} and ${roomUsage.createdAt} > ${hourStart})`,
      oldest: sql<
        number | null
      >`min(${roomUsage.createdAt}) filter (where ${roomUsage.userId} = ${userId} and ${roomUsage.createdAt} > ${hourStart})`,
    })
    .from(roomUsage)
    .where(and(eq(roomUsage.roomId, room.id), gte(roomUsage.createdAt, Math.min(dayStart, hourStart))))
    .get()!
  const pending = usageReservations.get(room.id)
  let userPending = 0
  for (const entry of pending ?? []) if (entry.userId === userId) userPending++
  const daily = dayCount + (pending?.size ?? 0) + reserve > room.guestQuota.perDay
  const hourly = hourCount + userPending + reserve > room.guestQuota.perHour
  if (daily || hourly) {
    const hourlyReset = (oldest ?? now) + 3600000
    const resetAt = Math.max(daily ? dayStart + 86400000 : 0, hourly ? hourlyReset : 0)
    const message = t('房间生成额度已用尽，请稍后重试')
    liveHub.publishToUser(userId, {
      type: 'room.quota',
      topic: `user:${userId}`,
      data: { roomId: room.id, code: 'ROOM_QUOTA', message, resetAt },
    })
    throw new HttpError(429, 'ROOM_QUOTA', message, { resetAt })
  }
}

/** 先预占再调用模型，避免文本和语音并发通过同一个剩余额度。 */
export function reserveUsage(room: Room, userId: string) {
  checkQuota(room, userId)
  let set = usageReservations.get(room.id)
  if (!set) {
    set = new Set()
    usageReservations.set(room.id, set)
  }
  const entry = { userId }
  set.add(entry)
  return () => {
    if (!set.delete(entry)) return
    if (!set.size) usageReservations.delete(room.id)
  }
}
