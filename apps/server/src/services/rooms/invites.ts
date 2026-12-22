import { randomBytes } from 'node:crypto'
import type { roomInviteInput } from '@nobot/shared'
import { and, eq, or } from 'drizzle-orm'
import type { z } from 'zod'
import { newId } from '../../db/client'
import { systemDatabase as system } from '../../db/system-client'
import { roomBans, roomInvites } from '../../db/system-schema'
import { HttpError } from '../../errors'
import { t } from '../../i18n'
import { currentUser } from '../../user-context'
import { hashToken } from '../session-cookie'
import { blocked, friendIds, notify } from '../social'
import { members, membership, roomRow, unavailable } from './access'

export function createInvite(id: string, input: z.infer<typeof roomInviteInput>) {
  const { room, member } = membership(id)
  if (input.kind === 'direct' && !input.targetUserId?.trim())
    throw new HttpError(400, 'VALIDATION', t('直接邀请必须指定目标用户'))
  if (member.role === 'spectator') throw new HttpError(403, 'INVITE_SPECTATOR_FORBIDDEN', t('旁观者不能创建邀请'))
  if (input.role === 'spectator' && !room.allowSpectators)
    throw new HttpError(403, 'ROOM_SPECTATORS_DISABLED', t('此房间不允许旁观者'))
  if (input.role === 'spectator' && member.role === 'player')
    throw new HttpError(403, 'INVITE_SPECTATOR_ROLE_FORBIDDEN', t('玩家不能创建旁观邀请'))
  if (member.role === 'player' && !room.allowMemberInvites)
    throw new HttpError(403, 'INVITE_MEMBERS_DISABLED', t('此房间不允许玩家创建邀请'))
  if (input.kind === 'direct') {
    const target = input.targetUserId!
    if (target === currentUser().id) throw new HttpError(403, 'INVITE_SELF', t('不能邀请自己'))
    if (blocked(currentUser().id, target) || blocked(room.hostUserId, target))
      throw new HttpError(403, 'INVITE_TARGET_UNAVAILABLE', t('暂时无法邀请此用户'))
    if (!friendIds(currentUser().id).includes(target))
      throw new HttpError(403, 'INVITE_NOT_FRIEND', t('只能直接邀请好友'))
  }
  const token = input.kind === 'link' ? randomBytes(32).toString('base64url') : undefined
  const invite = system()
    .insert(roomInvites)
    .values({
      id: newId(),
      roomId: id,
      createdBy: currentUser().id,
      kind: input.kind,
      role: input.role,
      targetUserId: input.kind === 'direct' ? input.targetUserId : null,
      tokenHash: token ? hashToken(token) : null,
      expiresAt: Date.now() + input.expiresIn,
      maxUses: input.maxUses ?? (input.kind === 'direct' ? 1 : null),
    })
    .returning()
    .get()
  if (invite.targetUserId)
    notify(invite.targetUserId, 'room.invite', currentUser().id, {
      inviteId: invite.id,
      roomId: id,
      name: room.name,
      contentRating: room.contentRating,
      ...(room.contentRating === 'general' ? { description: room.description } : {}),
    })
  const { tokenHash: _, ...dto } = invite
  return { ...dto, status: inviteStatus(invite), ...(token ? { token, url: `/join/${token}` } : {}) }
}
export function inviteStatus(invite: {
  revokedAt: number | null
  expiresAt: number
  maxUses: number | null
  uses: number
}) {
  if (invite.revokedAt !== null) return 'revoked' as const
  if (invite.expiresAt <= Date.now()) return 'expired' as const
  if (invite.maxUses !== null && invite.uses >= invite.maxUses) return 'used_up' as const
  return 'active' as const
}
export function validInvite(value: string, userId = currentUser().id, allowMember = false) {
  const tokenHash = hashToken(value)
  const invite = system()
    .select()
    .from(roomInvites)
    .where(or(eq(roomInvites.id, value), eq(roomInvites.tokenHash, tokenHash)))
    .get()
  if (!invite || (invite.kind === 'link' && invite.tokenHash !== tokenHash)) throw unavailable()
  const room = roomRow(invite.roomId)
  const member = members(room.id).find((m) => m.userId === userId)
  const banned = system()
    .select()
    .from(roomBans)
    .where(and(eq(roomBans.roomId, room.id), eq(roomBans.userId, userId)))
    .get()
  if (banned) throw new HttpError(403, 'ROOM_BANNED', t('你已被禁止加入此房间'))
  if (room.status === 'archived' || blocked(room.hostUserId, userId)) throw unavailable()
  if (allowMember && member) return { invite, room }
  if (invite.kind === 'direct' && invite.targetUserId !== userId && invite.createdBy !== userId && !member)
    throw unavailable()
  const status = inviteStatus(invite)
  if (status !== 'active') {
    if (invite.kind !== 'link' && !member && invite.createdBy !== userId) throw unavailable()
    const labels = { expired: t('邀请已过期'), used_up: t('邀请次数已用尽'), revoked: t('邀请已撤销') }
    throw new HttpError(410, `INVITE_${status.toUpperCase()}`, labels[status])
  }
  return { invite, room }
}
