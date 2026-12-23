import {
  type ChannelAccountDTO,
  type ChannelBindingDTO,
  type ChannelLogEntry,
  channelAccountInput,
} from '@nobot/shared'
import { and, eq, lt, sql } from 'drizzle-orm'
import { db, getSetting, setSetting } from '../../../db/client'
import {
  channelAccounts,
  channelActorLocations,
  channelActors,
  channelBindings,
  channelInbox,
  channelRequests,
  chats,
} from '../../../db/schema'
import { HttpError } from '../../../errors'
import { t } from '../../../i18n'
import { SECRET_MASK } from '../../types'
import { implementationCapabilities } from './capabilities'
import { primaryBinding } from './cross-platform'
import { miniAppUrl, publicBaseUrl } from './miniapp'
import { getProvider } from './providers'
import { asChannelActor } from './rooms'
import { openCredentials } from './secrets'

export function accountRow(id: string) {
  const account = db.select().from(channelAccounts).where(eq(channelAccounts.id, id)).get()
  if (!account) throw new HttpError(404, 'NOT_FOUND', t('渠道账号不存在'))
  return {
    ...account,
    config: channelAccountInput.parse({ ...account, credentials: openCredentials(account.credentials) }),
  }
}
export type AccountRow = Omit<ReturnType<typeof accountRow>, 'providerState'> & {
  providerState?: ReturnType<typeof accountRow>['providerState']
}
export function accountDTO(row: typeof channelAccounts.$inferSelect): ChannelAccountDTO {
  const config = channelAccountInput.parse({ ...row, credentials: openCredentials(row.credentials) })
  const provider = getProvider(config.provider)
  return {
    ...config,
    providerName:
      provider?.name ??
      (typeof row.botSnapshot.providerName === 'string' ? row.botSnapshot.providerName : config.provider),
    providerAvailable: !!provider,
    riskNotice:
      provider?.riskNotice ??
      (typeof row.botSnapshot.providerRiskNotice === 'string' ? row.botSnapshot.providerRiskNotice : null),
    implementation:
      config.provider === 'onebot11'
        ? ((row.botSnapshot.implementation as { name: string; version: string } | undefined) ?? null)
        : null,
    canManageBots: row.botSnapshot.can_manage_bots === true,
    managedBy: row.managedBy,
    miniApp: provider?.definition
      ? { available: false }
      : config.provider === 'onebot11'
        ? { available: !!publicBaseUrl(), reason: publicBaseUrl() ? undefined : t('请先设置 HTTPS 公网地址') }
        : miniAppUrl(row.id)
          ? { available: true, url: miniAppUrl(row.id) }
          : { available: false, reason: t('请先设置 HTTPS 公网地址') },
    bindingCount: db.select().from(channelBindings).where(eq(channelBindings.accountId, row.id)).all().length,
    pendingRequestCount: db
      .select()
      .from(channelRequests)
      .where(and(eq(channelRequests.accountId, row.id), eq(channelRequests.state, 'pending')))
      .all().length,
    id: row.id,
    providerStatus: row.status === 'offline' || row.status === 'paused' ? row.status : undefined,
    status: provider && row.status !== 'offline' && row.status !== 'paused' ? row.status : 'error',
    lastError: provider ? row.lastError : 'PROVIDER_UNAVAILABLE',
    cursor: row.cursor,
    botId: row.botId,
    botUsername: row.botUsername,
    botSnapshot: row.botSnapshot,
    presenceSync: row.presenceSync,
    credentials: SECRET_MASK,
    capabilities:
      config.provider === 'onebot11'
        ? implementationCapabilities(
            String((row.botSnapshot.implementation as { name?: string } | undefined)?.name ?? ''),
            Array.isArray(row.botSnapshot.unsupportedActions)
              ? row.botSnapshot.unsupportedActions.filter((action): action is string => typeof action === 'string')
              : [],
          )
        : (provider?.capabilities ?? {}),
  }
}
export function bindingRow(id: string): ChannelBindingDTO {
  const row = db.select().from(channelBindings).where(eq(channelBindings.id, id)).get()
  if (!row) throw new HttpError(404, 'NOT_FOUND', t('渠道绑定不存在'))
  return bindingDTO(row)
}
/** 生成轮询只需要定位任务和房间，避免每 100ms 为每条绑定统计成员和关联账号。 */
export function activeJobBindings() {
  const { id, accountId, chatId, roomId } = channelBindings
  return db
    .select({ id, accountId, chatId, roomId })
    .from(channelBindings)
    .where(eq(channelBindings.state, 'active'))
    .all()
}

export function listBindings(accountId?: string): ChannelBindingDTO[] {
  return db
    .select()
    .from(channelBindings)
    .where(accountId ? eq(channelBindings.accountId, accountId) : undefined)
    .all()
    .map(bindingDTO)
}
/** 表中没有创建时间列，rowid 保留插入顺序，不能使用会变化的 lastActivityAt。 */
export function primaryBindingId(chatId: string) {
  const rows = db.select().from(channelBindings).where(eq(channelBindings.chatId, chatId)).orderBy(sql`rowid`).all()
  return primaryBinding(rows, getSetting<string>(`channels:primary:${chatId}`))?.id
}
export function markReceived(accountId: string, externalEventId: string, now: number) {
  db.delete(channelInbox)
    .where(lt(channelInbox.receivedAt, now - 7 * 86400000))
    .run()
  return (
    db
      .insert(channelInbox)
      .values({ accountId, externalEventId, receivedAt: now })
      .onConflictDoNothing()
      .returning()
      .all().length > 0
  )
}
/** 日志只接收受控短码和本地翻译，不能传入平台异常或凭据。 */
export function channelLog(entry: ChannelLogEntry) {
  const logs = getSetting<ChannelLogEntry[]>('channels:log') ?? []
  setSetting('channels:log', [...logs, entry].slice(-200))
}

/** 位置记录只表示见过成员，展示数量仍要经过当前房间及账号授权检查。 */
function bindingDTO(row: typeof channelBindings.$inferSelect): ChannelBindingDTO {
  const { locationKey: _, topicTitle: __, ...value } = row
  const binding = {
    ...value,
    primary: row.id === primaryBindingId(row.chatId),
    chatTitle: db.select().from(chats).where(eq(chats.id, row.chatId)).get()?.title ?? '',
    memberCount: 0,
    voicePreference: getSetting<ChannelBindingDTO['voicePreference']>(`channels:voice-preference:${row.id}`) ?? null,
    siblings: db
      .select()
      .from(channelBindings)
      .where(eq(channelBindings.chatId, row.chatId))
      .all()
      .filter((other) => other.id !== row.id)
      .map((other) => {
        const account = accountDTO(accountRow(other.accountId))
        return {
          id: other.id,
          primary: other.id === primaryBindingId(row.chatId),
          provider: account.provider,
          providerName: account.providerName,
          accountName: account.name,
          title: other.title,
        }
      }),
  }
  const seen = db
    .select()
    .from(channelActorLocations)
    .where(and(eq(channelActorLocations.accountId, row.accountId), eq(channelActorLocations.chat, row.chat)))
    .all()
  const ids = new Set(
    seen.filter((s) => row.isolation !== 'per-topic' || s.thread === row.thread).map((s) => s.actorId),
  )
  for (const actor of db.select().from(channelActors).all()) {
    if (!ids.has(actor.id) || (row.isolation === 'per-user' && actor.externalId !== row.actor)) continue
    try {
      asChannelActor(binding, actor, () => {})
      binding.memberCount++
    } catch {
      // 被封禁、离开房间或尚未授权的成员不计入数量。
    }
  }
  return binding
}
export function recordActorSeen(
  accountId: string,
  actor: typeof channelActors.$inferSelect,
  chat: string,
  thread = '',
) {
  const updated = db
    .update(channelActors)
    .set({ accountIds: [...new Set([...actor.accountIds, accountId])], lastSeenAt: Date.now() })
    .where(eq(channelActors.id, actor.id))
    .returning()
    .get()
  db.insert(channelActorLocations).values({ actorId: actor.id, accountId, chat, thread }).onConflictDoNothing().run()
  return updated
}
