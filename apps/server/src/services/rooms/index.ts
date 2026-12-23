import { copyFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  type createRoomInput,
  type RoomDTO,
  type RoomPersonaInput,
  type roomJoinInput,
  roomPermissions,
  type updateRoomInput,
} from '@nobot/shared'
import { and, eq, or, sql } from 'drizzle-orm'
import type { z } from 'zod'
import { db, newId, setSetting } from '../../db/client'
import { messages, personas, roomEvents, roomMessageIndex, roomUsage } from '../../db/schema'
import { systemDatabase as system } from '../../db/system-client'
import { roomBans, roomInvites, roomMembers, rooms, users } from '../../db/system-schema'
import { HttpError } from '../../errors'
import { t } from '../../i18n'
import { thumbFile } from '../../lib/files'
import { cleanName, stripBidi } from '../../lib/input-text'
import { currentPaths, currentUser } from '../../user-context'
import { getChatRow } from '../chat-reader'
import { abortGeneration } from '../generation/jobs'
import { liveHub } from '../live/hub'
import { logError } from '../logs'
import {
  asHost,
  charactersForRoom,
  members,
  membership,
  type Room,
  refused,
  requireRole,
  roomRow,
  unavailable,
} from './access'
import { roomCover } from './dto'
import { directoryChange, event, publish } from './events'
import { nextSession, resumeExtensions, unreadForMember } from './extensions'
import { validInvite } from './invites'
import { lobbyAssetUrl } from './lobby'
import {
  appendInitiativeMember,
  initiativeSnapshot,
  removeInitiativeMember,
  restoreChoices,
  resumeRoom,
  roundSnapshot,
  stopRoomTimers,
} from './trpg'
import { resetTurnState } from './turn-state'
import { rescheduleRoom } from './turns'

export {
  asHost,
  charactersForRoom,
  checkWritable,
  findHostedRoom,
  findRoom,
  members,
  membership,
  type Room,
  refused,
  requireRole,
  roomRow,
  unavailable,
} from './access'
export { changed, directoryChange, event, projectRoomEvent, publish, subscribeRoomEvents } from './events'
export { createInvite, inviteStatus, validInvite } from './invites'
export { checkQuota, hasRoomReservations, reserveUsage, usage } from './quota'

export function roomDetail(id: string): RoomDTO {
  return describeRoom(membership(id))
}

function describeRoom({ room, member }: ReturnType<typeof membership>): RoomDTO {
  const id = room.id
  const roster = members(id)
  const online = new Set(liveHub.topicUsers(`room:${id}`))
  const { initiative, round, unreadCount } = asHost(room, () => {
    restoreChoices(room)
    return {
      initiative: initiativeSnapshot(room),
      round: roundSnapshot(room, Date.now(), roster),
      unreadCount: unreadForMember(room, member).count,
    }
  })
  const active = initiative.order[initiative.current]
  const writable =
    member.role !== 'spectator' && room.status === 'active' && member.acceptedRulesVersion === room.rulesVersion
  return {
    ...room,
    coverAsset: room.coverAsset?.startsWith('/api/assets/')
      ? `/api/rooms/${room.id}/scope${roomCover(room.coverAsset)!.slice(4)}`
      : room.coverAsset,
    nextSession: nextSession(member),
    spectators: roster.filter((m) => m.role === 'spectator'),
    members: roster.filter((m) => m.role !== 'spectator').map((m) => ({ ...m, inRoom: online.has(m.userId) })),
    myUserId: member.userId,
    myRole: member.role,
    permissions: {
      ...roomPermissions(
        member.role,
        room.status === 'active',
        member.acceptedRulesVersion === room.rulesVersion,
        room.allowMemberInvites,
        room.allowGmKick,
      ),
      canApproveCharacters: member.role === 'owner' || (member.role === 'gm' && room.gmApprovesCharacters),
      canSendIc:
        writable && (room.turnMode !== 'initiative' || (active?.kind === 'member' && active.id === member.userId)),
      canPickChoice:
        writable &&
        (room.choiceMode === 'vote' ? member.role === 'player' : room.choiceMode !== 'gm' || member.role !== 'player'),
    },
    unreadCount,
    round,
    initiative,
  }
}
export function listRooms() {
  return system()
    .select({ room: rooms, member: roomMembers })
    .from(rooms)
    .innerJoin(roomMembers, eq(roomMembers.roomId, rooms.id))
    .where(and(eq(roomMembers.userId, currentUser().id), eq(roomMembers.state, 'active')))
    .all()
    .flatMap((scope) => {
      try {
        return [describeRoom(scope)]
      } catch {
        return []
      }
    })
}
function personaSnapshot(personaId?: string) {
  const p = personaId ? db.select().from(personas).where(eq(personas.id, personaId)).get() : undefined
  if (personaId && !p) throw new HttpError(400, 'INVALID_PERSONA', t('所选人设不存在或不属于你'))
  return {
    personaName: cleanName(p?.name ?? currentUser().name).slice(0, 100),
    personaDescription: (p?.description ?? '').slice(0, 8000),
    personaAvatarFile: p?.avatarFile ?? null,
  }
}
function copyPersona(room: Room, personaId: string) {
  const p = personaSnapshot(personaId)
  const userId = currentUser().id
  const sheet = db.select().from(personas).where(eq(personas.id, personaId)).get()?.sheet ?? null
  asHost(room, () => setSetting(`room-sheet:${room.id}:${userId}`, sheet))
  if (p.personaAvatarFile) {
    const source = join(currentPaths().avatars, p.personaAvatarFile)
    const file = `${newId()}.${p.personaAvatarFile.split('.').pop()}`
    asHost(room, () => copyFileSync(source, join(currentPaths().avatars, file)))
    const thumbnail = join(currentPaths().avatars, thumbFile(p.personaAvatarFile))
    asHost(room, () => copyFileSync(thumbnail, join(currentPaths().avatars, thumbFile(file))))
    p.personaAvatarFile = file
  }
  return p
}
export function createRoom(input: z.infer<typeof createRoomInput>) {
  input = sanitizeSettings(input)
  getChatRow(input.chatId)
  if (system().select().from(rooms).where(eq(rooms.chatId, input.chatId)).get())
    throw new HttpError(409, 'ROOM_ALREADY_EXISTS', t('此会话已经开启了房间'))
  const { personaId, ...settings } = input
  const now = Date.now(),
    id = newId(),
    userId = currentUser().id
  system().transaction(() => {
    system()
      .insert(rooms)
      .values({
        ...settings,
        turnMode: settings.turnMode ?? (settings.mode === 'trpg' ? 'host' : 'smart'),
        id,
        hostUserId: userId,
        createdAt: now,
        updatedAt: now,
      })
      .run()
    system()
      .insert(roomMembers)
      .values({
        roomId: id,
        userId,
        role: 'owner',
        ...personaSnapshot(personaId),
        acceptedRulesVersion: 1,
        joinedAt: now,
      })
      .run()
  })
  const room = roomRow(id)
  setSetting(
    `room-sheet:${id}:${userId}`,
    personaId ? (db.select().from(personas).where(eq(personas.id, personaId)).get()?.sheet ?? null) : null,
  )
  const initial = db.transaction(() => {
    const owner = membership(id).member
    for (const message of db
      .select()
      .from(messages)
      .where(and(eq(messages.chatId, input.chatId), eq(messages.role, 'user')))
      .all()) {
      const name = message.meta.name ?? owner.personaName
      db.update(messages)
        .set({ meta: { ...message.meta, author: { userId, name }, name, channel: message.meta.channel ?? 'ic' } })
        .where(eq(messages.id, message.id))
        .run()
    }
    for (const m of db.select().from(messages).where(eq(messages.chatId, input.chatId)).all())
      db.insert(roomMessageIndex).values({ roomId: id, messageId: m.id, seq: 0 }).run()
    return event(room, 'room.settings', userId, { settings: room })
  })
  publish(initial)
  asHost(room, () => resumeRoom(room))
  return roomDetail(id)
}
export function updateRoom(id: string, input: z.infer<typeof updateRoomInput>) {
  const { room } = requireRole(id, ['owner'])
  input = sanitizeSettings(input)
  const count = members(id).filter((m) => m.role !== 'spectator').length
  if (input.maxMembers !== undefined && input.maxMembers < count)
    throw new HttpError(400, 'ROOM_CAPACITY_TOO_SMALL', t('房间人数上限不能小于当前玩家人数（{count}）', { count }))
  const spectators = members(id).filter((m) => m.role === 'spectator').length
  if (input.maxSpectators !== undefined && input.maxSpectators < spectators)
    throw new HttpError(
      400,
      'ROOM_CAPACITY_TOO_SMALL',
      t('旁观人数上限不能小于当前旁观人数（{count}）', { count: spectators }),
    )
  if (input.status === 'archived') asHost(room, () => abortGeneration(room.chatId))
  const bump = (['contentRating', 'contentNotes', 'rules', 'allowSpectators'] as const).some(
    (k) => input[k] !== undefined && input[k] !== room[k],
  )
  directoryChange(
    room,
    currentUser().id,
    'room.settings',
    {
      settings: { ...room, ...input, rulesVersion: room.rulesVersion + Number(bump) },
      ...(input.status === 'archived' ? { reason: 'room_closed' } : {}),
    },
    () => {
      system()
        .update(rooms)
        .set({ ...input, rulesVersion: room.rulesVersion + Number(bump), updatedAt: Date.now() })
        .where(eq(rooms.id, id))
        .run()
      if (bump)
        system()
          .update(roomMembers)
          .set({ acceptedRulesVersion: room.rulesVersion + 1 })
          .where(
            and(
              eq(roomMembers.roomId, id),
              or(eq(roomMembers.userId, currentUser().id), eq(roomMembers.role, 'owner')),
            ),
          )
          .run()
    },
  )
  try {
    rescheduleRoom(id)
    const latestRoom = roomRow(id)
    asHost(latestRoom, () => resumeRoom(latestRoom))
  } catch (error) {
    logError('room update notifications', error)
  }
  return roomDetail(id)
}
export function deleteRoom(id: string) {
  const { room } = requireRole(id, ['owner'])
  asHost(room, () => abortGeneration(room.chatId))
  for (const m of members(id)) {
    liveHub.publishToUser(m.userId, {
      type: 'room.removed',
      topic: `user:${m.userId}`,
      data: { roomId: id, reason: 'online_play_off' },
    })
    liveHub.disconnectUserFromTopic(m.userId, `room:${id}`)
  }
  asHost(room, () =>
    db.transaction(() => {
      db.delete(roomMessageIndex).where(eq(roomMessageIndex.roomId, id)).run()
      db.delete(roomEvents).where(eq(roomEvents.roomId, id)).run()
      db.delete(roomUsage).where(eq(roomUsage.roomId, id)).run()
    }),
  )
  system().delete(rooms).where(eq(rooms.id, id)).run()
  stopRoomTimers(id)
  resetTurnState(id)
}
export function lobby(value: string) {
  const { room, invite } = validInvite(value, currentUser().id, true)
  const alreadyInRoom = members(room.id).some((m) => m.userId === currentUser().id)
  const host = system().select().from(users).where(eq(users.id, room.hostUserId)).get()!
  return {
    id: room.id,
    ...(alreadyInRoom ? { alreadyInRoom: true, room: roomDetail(room.id) } : {}),
    name: room.name,
    description: room.description,
    coverAsset: lobbyAssetUrl(value, room.coverAsset),
    hostName: host.name,
    inviteRole: invite.role,
    spectatorHistory: room.spectatorHistory,
    spectators: members(room.id)
      .filter((m) => m.role === 'spectator')
      .map((m) => m.personaName),
    members: members(room.id)
      .filter((m) => m.role !== 'spectator')
      .map((m) => m.personaName),
    characters: asHost(room, () =>
      charactersForRoom(room).map((c) => ({
        name: c.name,
        avatarUrl: lobbyAssetUrl(value, c.avatarFile ? `/api/assets/avatars/${thumbFile(c.avatarFile)}` : null),
        description: c.creatorNotes.slice(0, 200),
      })),
    ),
    contentRating: room.contentRating,
    contentNotes: room.contentNotes,
    rules: room.rules,
    rulesVersion: room.rulesVersion,
    payer: t('模型由 {name} 提供', { name: host.name }),
    historyNote:
      invite.role === 'spectator' && room.spectatorHistory === 'since-join'
        ? t('旁观者只能查看加入后的公共历史')
        : t('加入后可以查看全部公共历史'),
    guestQuota: room.guestQuota,
  }
}
export function joinRoom(input: z.infer<typeof roomJoinInput>) {
  const userId = currentUser().id
  const { room: initial } = validInvite(input.invite, userId, true)
  if (members(initial.id).some((m) => m.userId === userId)) {
    appendInitiativeMember(initial, userId)
    return { ...roomDetail(initial.id), alreadyInRoom: true }
  }
  const snapshot = copyPersona(initial, input.personaId)
  const id = directoryChange(initial, userId, 'room.member', { action: 'joined', userId }, () => {
    const { invite, room } = validInvite(input.invite)
    const user = system().select().from(users).where(eq(users.id, userId)).get()
    if (!user || user.disabled) throw unavailable()
    if (input.acceptedRulesVersion !== room.rulesVersion)
      throw new HttpError(409, 'RULES_CHANGED', t('请先同意最新房间规则'))
    const existing = system()
      .select()
      .from(roomMembers)
      .where(and(eq(roomMembers.roomId, room.id), eq(roomMembers.userId, userId)))
      .get()
    if (existing?.state === 'active') return room.id
    if (invite.role === 'spectator' && !room.allowSpectators)
      throw new HttpError(403, 'ROOM_SPECTATORS_DISABLED', t('此房间不允许旁观者'))
    if (
      members(room.id).filter((m) => (m.role === 'spectator') === (invite.role === 'spectator')).length >=
      (invite.role === 'spectator' ? room.maxSpectators : room.maxMembers)
    )
      throw invite.role === 'spectator'
        ? new HttpError(409, 'ROOM_SPECTATORS_FULL', t('旁观席已满'))
        : new HttpError(409, 'ROOM_FULL', t('房间人数已满'))
    system()
      .update(roomInvites)
      .set({ uses: invite.uses + 1 })
      .where(eq(roomInvites.id, invite.id))
      .run()
    system()
      .insert(roomMembers)
      .values({
        roomId: room.id,
        userId,
        role: invite.role,
        ...snapshot,
        acceptedRulesVersion: room.rulesVersion,
        joinedAt: Date.now(),
        joinedSeq: asHost(
          room,
          () =>
            db
              .select({ n: sql<number>`coalesce(max(${roomEvents.seq}), 0)` })
              .from(roomEvents)
              .where(eq(roomEvents.roomId, room.id))
              .get()!.n,
        ),
      })
      .onConflictDoUpdate({
        target: [roomMembers.roomId, roomMembers.userId],
        set: {
          ...snapshot,
          state: 'active',
          role: invite.role,
          acceptedRulesVersion: room.rulesVersion,
          joinedAt: Date.now(),
          joinedSeq: asHost(
            room,
            () =>
              db
                .select({ n: sql<number>`coalesce(max(${roomEvents.seq}), 0)` })
                .from(roomEvents)
                .where(eq(roomEvents.roomId, room.id))
                .get()!.n,
          ),
        },
      })
      .run()
    return room.id
  })
  const latest = roomRow(id)
  asHost(latest, () => {
    appendInitiativeMember(latest, userId)
    resumeRoom(latest)
  })
  return roomDetail(id)
}
export function removeMember(id: string, userId: string, action: 'left' | 'kicked' | 'banned') {
  const { room, member } = membership(id)
  const target = membership(id, userId).member
  if (target.role === 'owner')
    throw new HttpError(403, 'ROOM_OWNER_REMOVAL_FORBIDDEN', t('房主不能离开或被移除，请先转让或解散房间'))
  if (
    action === 'left'
      ? userId !== currentUser().id
      : action === 'banned'
        ? member.role !== 'owner'
        : !(member.role === 'owner' || (member.role === 'gm' && room.allowGmKick && target.role === 'player'))
  )
    throw refused()
  directoryChange(room, currentUser().id, 'room.member', { action, userId }, () => {
    if (action === 'banned')
      system()
        .insert(roomBans)
        .values({ roomId: id, userId, by: currentUser().id, createdAt: Date.now() })
        .onConflictDoNothing()
        .run()
    system()
      .update(roomMembers)
      .set({ state: action === 'left' ? 'left' : 'kicked' })
      .where(and(eq(roomMembers.roomId, id), eq(roomMembers.userId, userId)))
      .run()
  })
  asHost(room, () => removeInitiativeMember(room, userId))
  liveHub.publishToUser(userId, { type: 'room.removed', topic: `user:${userId}`, data: { roomId: id, reason: action } })
  liveHub.disconnectUserFromTopic(userId, `room:${id}`)
}
/** 角色写入后同步先攻；通知失败不影响已提交的角色变更。 */
export function changeMemberRole(id: string, userId: string, role: 'player' | 'gm' | 'spectator') {
  const { room } = requireRole(id, ['owner'])
  const target = membership(id, userId).member
  if (target.role === 'owner') throw new HttpError(403, 'ROOM_OWNER_ROLE_FIXED', t('不能修改房主身份，请使用房主转让'))
  const active = members(id)
  if (
    target.role === 'spectator' &&
    role !== 'spectator' &&
    active.filter((m) => m.role !== 'spectator').length >= room.maxMembers
  )
    throw new HttpError(409, 'ROOM_FULL', t('房间人数已满'))
  if (role === 'spectator') {
    if (!room.allowSpectators) throw new HttpError(403, 'ROOM_SPECTATORS_DISABLED', t('此房间不允许旁观者'))
    if (target.role !== 'spectator' && active.filter((m) => m.role === 'spectator').length >= room.maxSpectators)
      throw new HttpError(409, 'ROOM_SPECTATORS_FULL', t('旁观席已满'))
  }
  directoryChange(room, currentUser().id, 'room.member', { action: 'role', userId, role }, () => {
    system()
      .update(roomMembers)
      .set({ role })
      .where(and(eq(roomMembers.roomId, id), eq(roomMembers.userId, userId)))
      .run()
  })
  try {
    asHost(room, () => {
      if (role === 'spectator') removeInitiativeMember(room, userId)
      else if (target.role === 'spectator') appendInitiativeMember(room, userId)
    })
  } catch (error) {
    logError('room role notifications', error)
  }
  return roomDetail(id)
}
export function updatePersona(id: string, input: string | RoomPersonaInput) {
  const { room, member } = membership(id)
  const changes = typeof input === 'string' ? { personaId: input } : input
  const snapshot = changes.personaId
    ? copyPersona(room, changes.personaId)
    : {
        personaName: member.personaName,
        personaDescription: member.personaDescription,
        personaAvatarFile: member.personaAvatarFile,
      }
  if (changes.name !== undefined) snapshot.personaName = cleanName(changes.name)
  if (changes.description !== undefined) snapshot.personaDescription = changes.description
  directoryChange(
    room,
    currentUser().id,
    'room.member',
    { action: 'persona', userId: currentUser().id, ...snapshot },
    () => {
      system()
        .update(roomMembers)
        .set(snapshot)
        .where(and(eq(roomMembers.roomId, id), eq(roomMembers.userId, currentUser().id)))
        .run()
    },
  )
  return roomDetail(id)
}
export function acceptRules(id: string, version: number) {
  const { room } = membership(id)
  if (version !== room.rulesVersion) throw new HttpError(409, 'RULES_CHANGED', t('请先同意最新房间规则'))
  system()
    .update(roomMembers)
    .set({ acceptedRulesVersion: version })
    .where(and(eq(roomMembers.roomId, id), eq(roomMembers.userId, currentUser().id)))
    .run()
  return roomDetail(id)
}
export { visibleRoomFor } from './visibility'

/** 房间服务的启动入口，目录可用后再恢复房主库中的状态机。 */
export function resumeRoomStates() {
  for (const room of system().select().from(rooms).all()) {
    try {
      if (room.status === 'active') {
        asHost(room, () => resumeRoom(room))
        rescheduleRoom(room.id)
      }
      resumeExtensions(room)
    } catch (error) {
      logError('room resume notifications', error)
    }
  }
}

/** 名称清洗在服务边界执行，渠道和网页使用相同的规则。 */
function sanitizeSettings<T extends { name?: string; description?: string }>(input: T): T {
  const result = { ...input }
  if (result.name !== undefined) {
    result.name = stripBidi(result.name).trim()
    if (!result.name) throw new HttpError(400, 'VALIDATION', t('房间名称不能为空'))
  }
  if (result.description !== undefined) result.description = stripBidi(result.description)
  return result
}
