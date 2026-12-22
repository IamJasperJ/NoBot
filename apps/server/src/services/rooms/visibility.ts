import { and, eq } from 'drizzle-orm'
import { systemDatabase as system } from '../../db/system-client'
import { roomMembers, rooms } from '../../db/system-schema'
import { liveHub } from '../live/hub'

/** 正在房间的状态只向同房间的好友公开，不能仅凭好友关系暴露私密房间。 */
export function visibleRoomFor(viewer: string, userId: string) {
  const shared = system()
    .select({ room: rooms })
    .from(rooms)
    .innerJoin(roomMembers, eq(roomMembers.roomId, rooms.id))
    .where(and(eq(roomMembers.userId, userId), eq(roomMembers.state, 'active')))
    .all()
  for (const { room } of shared) {
    if (!liveHub.topicUsers(`room:${room.id}`).includes(userId)) continue
    if (
      system()
        .select()
        .from(roomMembers)
        .where(and(eq(roomMembers.roomId, room.id), eq(roomMembers.userId, viewer), eq(roomMembers.state, 'active')))
        .get()
    )
      return { id: room.id, name: room.name }
  }
  return undefined
}
