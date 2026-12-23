import { buildChildrenMap, collectSubtree, expandToolSelection, findLatestLeaf, siblingOf } from '@nobot/core'
import type {
  ChatDTO,
  ChatPage,
  ChatSummary,
  CreateChatInput,
  ExcludeMessagesInput,
  MessageDTO,
  MessageMeta,
  SetVarsInput,
  UpdateChatInput,
} from '@nobot/shared'
import { createChatInput } from '@nobot/shared'
import { and, desc, eq, inArray, isNull, or } from 'drizzle-orm'
import { db, getSetting, newId } from '../db/client'
import { type ChatRow, characters, chatLorebooks, chats, groups, messages, roomEvents, roomUsage } from '../db/schema'
import { systemDatabase } from '../db/system-client'
import { rooms } from '../db/system-schema'
import { HttpError, notFound } from '../errors'
import { emitServerEvent } from '../extensions/registry'
import { t } from '../i18n'
import { currentUser } from '../user-context'
import { removeAttachmentFiles } from './attachments'
import { releaseChatBackgrounds, removeBackgroundFiles, requireBackground } from './backgrounds/backgrounds'
import { computeVars, getChatRow, loadGroupDTO, loadMessage, loadPath } from './chat-reader'
import { abortGenerationForChatDeletion, isGenerating } from './generation/jobs'
import {
  applyStageParse,
  backfillStage,
  computeStage,
  initialVars,
  resolvePlayPreset,
  resolveStateSchema,
} from './generation/stage'
import { liveHub } from './live/hub'
import { interruptMessageTasks } from './message-task-state'
import { getPlayPreset } from './playPresets'
import { getProfile } from './profiles'
import { getQuickReplies, quickReplyScope, setQuickReplyScope } from './quick-replies'
import { readableMessage } from './rooms/dto'
import { stopRoomTimers } from './rooms/trpg'
import { resetTurnState } from './rooms/turn-state'
import { SETTING_KEYS } from './settings'
import { deleteTemporaryActors } from './sprites/temporary-actors'

export { computeVars, getChatRow, loadGroupDTO, loadMessage, loadPath } from './chat-reader'

/** 手动修改挂在当前叶子上，切换分支和回放时自然遵循消息路径。 */
export function setVars(chatId: string, input: SetVarsInput) {
  const chat = getChatRow(chatId)
  if (isGenerating(chatId)) throw new HttpError(409, 'GENERATING', t('正在生成，稍后再修改变量'))
  if (!chat.activeLeafId) throw new HttpError(400, 'NO_MESSAGES', t('还没有消息，没法修改变量'))
  if (!resolvePlayPreset(chatId).data.interaction.varEdit)
    throw new HttpError(403, 'VAR_EDIT_DISABLED', t('这个会话的玩法预设不允许手动修改数值'))
  const message = loadMessage(chat.activeLeafId)
  const meta = { ...message.meta, varsManual: { ...message.meta.varsManual, ...input.set } }
  db.update(messages).set({ meta }).where(eq(messages.id, message.id)).run()
  emitServerEvent({ type: 'message:updated', message: loadMessage(message.id) })
  return { vars: computeVars(loadPath(message.id), initialVars(chatId).vars) }
}

// ---------------------------------------------------------------------------

function toSummary(row: ChatRow): ChatSummary {
  return {
    sourceProvider: row.sourceProvider,
    id: row.id,
    characterId: row.characterId,
    groupId: row.groupId,
    title: row.title,
    updatedAt: row.updatedAt,
  }
}

function chatLorebookIds(chatId: string): string[] {
  return db
    .select({ id: chatLorebooks.lorebookId })
    .from(chatLorebooks)
    .where(eq(chatLorebooks.chatId, chatId))
    .all()
    .map((r) => r.id)
}

export function toChatDTO(row: ChatRow): ChatDTO {
  return {
    ...toSummary(row),
    quickReplySetIds: quickReplyScope('chat', row.id),
    backgroundId: row.backgroundId,
    backgroundPinned: row.backgroundPinned,
    autoBackground: row.autoBackground,
    personaId: row.personaId,
    activeLeafId: row.activeLeafId,
    profileId: row.profileId,
    apiPresetId: row.apiPresetId,
    promptPresetId: row.promptPresetId,
    playPresetId: row.playPresetId,
    authorNote: row.authorNote,
    authorNoteDepth: row.authorNoteDepth,
    authorNoteRole: row.authorNoteRole,
    lorebookIds: chatLorebookIds(row.id),
    createdAt: row.createdAt,
  }
}

export function listChats(filter: { characterId?: string; groupId?: string }): ChatSummary[] {
  return db
    .select({ chat: chats })
    .from(chats)
    .leftJoin(characters, eq(characters.id, chats.characterId))
    .leftJoin(groups, eq(groups.id, chats.groupId))
    .where(
      and(
        filter.characterId ? eq(chats.characterId, filter.characterId) : undefined,
        !filter.characterId && filter.groupId ? eq(chats.groupId, filter.groupId) : undefined,
        or(
          and(eq(characters.id, chats.characterId), isNull(characters.deletedAt)),
          and(eq(groups.id, chats.groupId), isNull(groups.deletedAt)),
        ),
      ),
    )
    .orderBy(desc(chats.updatedAt))
    .all()
    .map(({ chat }) => toSummary(chat))
}

const shortDate = (now: number) =>
  new Date(now).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })

/**
 * 新建会话。
 * - 单人会话：开场白和所有备选开场白都作为根节点插入（互为 swipe），激活用户选的那一个
 * - 群聊：每个没被静音的成员的开场白依次接成一条链（和酒馆一样，开场每人打一声招呼）
 * 人设：角色设置了默认人设就用它，否则用全局默认人设。
 */
export function createChat(input: CreateChatInput): ChatDTO {
  const { characterId, groupId, greetingIndex } = createChatInput.parse(input)
  const now = Date.now()
  const chatId = newId()
  const defaultPersona = getSetting<string>(SETTING_KEYS.defaultPersonaId) ?? null

  if (characterId) {
    const character = db
      .select()
      .from(characters)
      .where(and(eq(characters.id, characterId), isNull(characters.deletedAt)))
      .get()
    if (!character) throw notFound(t('角色'))
    const greetings = [character.firstMes, ...character.alternateGreetings].filter((g) => g.trim())
    db.transaction((tx) => {
      tx.insert(chats)
        .values({
          id: chatId,
          characterId,
          personaId: character.defaultPersonaId ?? defaultPersona,
          title: `${character.name} · ${shortDate(now)}`,
          createdAt: now,
          updatedAt: now,
        })
        .run()
      let activeId: string | null = null
      for (const [i, content] of greetings.entries()) {
        const id = newId()
        tx.insert(messages)
          .values({
            id,
            chatId,
            parentId: null,
            role: 'assistant',
            content,
            speakerId: characterId,
            meta: { name: character.name },
            createdAt: now,
          })
          .run()
        if (i === Math.min(greetingIndex, greetings.length - 1)) activeId = id
      }
      tx.update(chats).set({ activeLeafId: activeId }).where(eq(chats.id, chatId)).run()
    })
  } else if (groupId) {
    const group = loadGroupDTO(groupId)
    const active = group.members.filter((m) => !m.muted)
    const rows = db
      .select()
      .from(characters)
      .where(
        inArray(
          characters.id,
          active.map((m) => m.characterId),
        ),
      )
      .all()
    // 按成员列表顺序
    const ordered = active.map((m) => rows.find((r) => r.id === m.characterId)).filter((r) => r !== undefined)
    db.transaction((tx) => {
      tx.insert(chats)
        .values({
          id: chatId,
          groupId,
          personaId: defaultPersona,
          title: `${group.name} · ${shortDate(now)}`,
          createdAt: now,
          updatedAt: now,
        })
        .run()
      let parentId: string | null = null
      for (const c of ordered) {
        if (!c.firstMes.trim()) continue
        const id = newId()
        tx.insert(messages)
          .values({
            id,
            chatId,
            parentId,
            role: 'assistant',
            content: c.firstMes,
            speakerId: c.id,
            meta: { name: c.name },
            createdAt: now,
          })
          .run()
        parentId = id
      }
      tx.update(chats).set({ activeLeafId: parentId }).where(eq(chats.id, chatId)).run()
    })
  }

  emitServerEvent({ type: 'chat:created', chatId })
  return toChatDTO(getChatRow(chatId))
}

/**
 * 在调用方可见的激活路径上分页。
 * before 为空时取最新的 limit 条；否则取 before 之前（更旧）的 limit 条。
 */
export function pageHistory(
  path: MessageDTO[],
  { before, limit: requestedLimit }: { before?: string; limit?: number },
) {
  const limit = Math.min(Math.max(requestedLimit ?? 100, 1), 500)
  const end = before ? path.findIndex((message) => message.id === before) : path.length
  if (end < 0) throw new HttpError(409, 'STALE_CHAT_CURSOR', t('会话历史已变化，请重新加载'))
  return { messages: path.slice(Math.max(0, end - limit), end), hasMore: end > limit }
}

export function getChatPage(
  chatId: string,
  opts: { before?: string; limit?: number },
  generating: boolean,
  visiblePath?: (path: MessageDTO[]) => MessageDTO[],
): ChatPage {
  const chat = getChatRow(chatId)
  // 开场白、开启指令前的旧消息还没解析过舞台指令，打开会话时补上（只在加载最新一页时做）
  if (!opts.before && !generating) backfillStage(chatId)
  const path = loadPath(chat.activeLeafId)
  // 游标属于读者能看到的路径，舞台和变量仍按完整分支计算。
  const page = pageHistory(visiblePath ? visiblePath(path) : path, opts)
  const play = resolvePlayPreset(chatId)
  return {
    chat: toChatDTO(chat),
    group: chat.groupId ? loadGroupDTO(chat.groupId) : null,
    ...page,
    generating,
    // 状态变量要看整条路径；翻旧页时前端不用它
    vars: opts.before ? {} : computeVars(path, initialVars(chatId).vars),
    stage: computeStage(chatId, path),
    playPresetId: play.id,
    stateSchema: play.data.directives.enabled ? resolveStateSchema(chatId, play.data) : {},
  }
}

export function updateChat(chatId: string, input: UpdateChatInput): ChatDTO {
  getChatRow(chatId)
  if (input.profileId != null) getProfile(input.profileId)
  if (input.playPresetId != null) getPlayPreset(input.playPresetId)
  if (input.backgroundId != null) requireBackground(input.backgroundId)
  const { lorebookIds, quickReplySetIds, ...rest } = input
  db.transaction((tx) => {
    if (quickReplySetIds) setQuickReplyScope('chat', chatId, quickReplySetIds)
    tx.update(chats)
      .set({ ...rest, updatedAt: Date.now() })
      .where(eq(chats.id, chatId))
      .run()
    if (lorebookIds) {
      tx.delete(chatLorebooks).where(eq(chatLorebooks.chatId, chatId)).run()
      for (const lorebookId of new Set(lorebookIds)) tx.insert(chatLorebooks).values({ chatId, lorebookId }).run()
    }
  })
  return toChatDTO(getChatRow(chatId))
}

export async function deleteChat(chatId: string) {
  const userId = currentUser().id
  // 正文删除后目录也删除；房主账号删除由系统库外键级联删除目录和 ACL。
  const room = systemDatabase()
    .select()
    .from(rooms)
    .where(and(eq(rooms.chatId, chatId), eq(rooms.hostUserId, userId)))
    .get()
  if (room) {
    systemDatabase().delete(rooms).where(eq(rooms.id, room.id)).run()
    stopRoomTimers(room.id)
    resetTurnState(room.id)
    for (const id of liveHub.topicUsers(`room:${room.id}`)) {
      liveHub.publishToUser(id, {
        type: 'room.removed',
        topic: `user:${id}`,
        data: { roomId: room.id, reason: 'room_closed' },
      })
      liveHub.disconnectUserFromTopic(id, `room:${room.id}`)
    }
    db.transaction(() => {
      db.delete(roomEvents).where(eq(roomEvents.roomId, room.id)).run()
      db.delete(roomUsage).where(eq(roomUsage.roomId, room.id)).run()
    })
  }
  const disposable = db.transaction(() => {
    const backgroundIds = releaseChatBackgrounds(chatId)
    const actorImageIds = deleteTemporaryActors(chatId)
    db.delete(chats).where(eq(chats.id, chatId)).run()
    return { backgroundIds, actorImageIds }
  })
  abortGenerationForChatDeletion(chatId)
  await Promise.all([
    ...disposable.backgroundIds.map((id) =>
      removeBackgroundFiles(id).catch((error) => console.error('删除会话背景失败', id, error)),
    ),
    ...Array.from(disposable.actorImageIds, (id) =>
      removeAttachmentFiles(id).catch((error) => console.error('删除临时立绘失败', id, error)),
    ),
  ])
}

/** 读出整个会话的树结构（只要 id 和 parent_id，很轻） */
function loadTree(chatId: string) {
  return db
    .select({ id: messages.id, parentId: messages.parentId })
    .from(messages)
    .where(eq(messages.chatId, chatId))
    .all()
}

/**
 * 左右切换 swipe：把激活叶子换成目标兄弟节点子树里最新的叶子。
 * 没有兄弟可切时返回 null，前端据此决定是否重新生成。
 */
export function swipe(chatId: string, messageId: string, direction: -1 | 1): string | null {
  if (isGenerating(chatId)) throw new HttpError(409, 'GENERATING', t('正在生成，稍后再切换'))
  const nodes = loadTree(chatId)
  const node = nodes.find((n) => n.id === messageId)
  if (!node) throw notFound(t('消息'))
  const children = buildChildrenMap(nodes)
  const target = siblingOf(children, node, direction)
  if (!target) return null

  const leaf = findLatestLeaf(children, target.id)
  db.update(chats).set({ activeLeafId: leaf, updatedAt: Date.now() }).where(eq(chats.id, chatId)).run()
  emitServerEvent({ type: 'message:updated', message: loadMessage(leaf) })
  return leaf
}

/**
 * 从某条消息开分支：把根到这条消息的路径复制成一个新会话（只复制这一条路径，不带其他 swipe）。
 * 会话设置（人设、预设、作者注释、世界书）一并复制。
 */
export function branchChat(chatId: string, messageId: string): ChatDTO {
  const chat = getChatRow(chatId)
  const source = loadPath(messageId)
  if (source.at(-1)?.chatId !== chatId) throw notFound(t('消息'))
  // 创建独立会话前先投影原路径，房间消息的可见范围和日志裁剪在这里继续生效。
  const path = source.map(readableMessage).filter((message) => !message.meta.hidden)
  if (path.at(-1)?.id !== messageId) throw notFound(t('消息'))
  const now = Date.now()
  const newChatId = newId()

  db.transaction((tx) => {
    tx.insert(chats)
      .values({
        ...chat,
        id: newChatId,
        title: t('{title}（分支）', { title: chat.title }),
        activeLeafId: null,
        createdAt: now,
        updatedAt: now,
      })
      .run()
    const parentId = copyPath(tx, newChatId, null, path)
    tx.update(chats).set({ activeLeafId: parentId }).where(eq(chats.id, newChatId)).run()
    for (const lorebookId of chatLorebookIds(chatId)) {
      tx.insert(chatLorebooks).values({ chatId: newChatId, lorebookId }).run()
    }
    const quickReplySetIds = quickReplyScope('chat', chatId)
    if (quickReplySetIds.length) {
      const known = new Set(getQuickReplies().sets.map((set) => set.id))
      setQuickReplyScope(
        'chat',
        newChatId,
        quickReplySetIds.filter((id) => known.has(id)),
      )
    }
  })
  return toChatDTO(getChatRow(newChatId))
}

export function editMessage(messageId: string, content: string, reasoning?: string): MessageDTO {
  const row = db.select().from(messages).where(eq(messages.id, messageId)).get()
  if (!row) throw notFound(t('消息'))
  if (row.status === 'streaming') throw new HttpError(409, 'BUSY', t('这条消息还在生成中，不能编辑'))
  const meta = applyStageParse(row.chatId, row, content)
  if (reasoning !== undefined) {
    if (reasoning.trim()) meta.reasoning = reasoning
    else delete meta.reasoning
  }
  db.update(messages).set({ content, meta }).where(eq(messages.id, messageId)).run()
  return loadMessage(messageId)
}

/**
 * 删除消息及其整棵子树（外键级联）。
 * 如果当前激活的叶子在被删的子树里，就把激活位置移到父节点那一支的最新叶子。
 */
export function deleteMessage(messageId: string) {
  const row = db.select().from(messages).where(eq(messages.id, messageId)).get()
  if (!row) throw notFound(t('消息'))
  if (row.status === 'streaming') throw new HttpError(409, 'BUSY', t('这条消息还在生成中，请先停止生成'))
  const chat = getChatRow(row.chatId)
  const nodes = loadTree(row.chatId)
  const removed = new Set(collectSubtree(buildChildrenMap(nodes), messageId))
  const removesActivePath = chat.activeLeafId !== null && removed.has(chat.activeLeafId)
  // 父节点可能已经完成，但级联删除会移除仍在生成的后代。
  if (removesActivePath && isGenerating(row.chatId))
    throw new HttpError(409, 'BUSY', t('这个会话正在生成中，请先等它结束或点停止'))

  db.transaction((tx) => {
    tx.delete(messages).where(eq(messages.id, messageId)).run()

    if (removesActivePath) {
      const remaining = buildChildrenMap(nodes.filter((n) => !removed.has(n.id)))
      let leaf: string | null = null
      if (row.parentId) leaf = findLatestLeaf(remaining, row.parentId)
      else {
        const root = remaining.get(null)?.at(-1)
        leaf = root ? findLatestLeaf(remaining, root.id) : null
      }
      tx.update(chats).set({ activeLeafId: leaf, updatedAt: Date.now() }).where(eq(chats.id, row.chatId)).run()
    }
  })
  emitServerEvent({ type: 'message:deleted', chatId: row.chatId, messageIds: [...removed] })
}

/** 图片任务未完成时多留一格，通用接口仍只能修改图片序号。 */
export function updateMessageImageIndex(messageId: string, imageIndex: number): MessageDTO {
  db.transaction(() => {
    const message = loadMessage(messageId)
    const extra = ['pending', 'error'].includes(message.meta.imageGen?.status ?? '') ? 1 : 0
    if (!Number.isInteger(imageIndex) || imageIndex < 0 || imageIndex >= (message.meta.images?.length ?? 0) + extra)
      throw new HttpError(400, 'VALIDATION', t('图片序号超出范围'))
    db.update(messages)
      .set({ meta: { ...message.meta, imageIndex } })
      .where(eq(messages.id, messageId))
      .run()
  })
  const saved = loadMessage(messageId)
  emitServerEvent({ type: 'message:updated', message: saved })
  return saved
}

function copyMessageMeta(meta: MessageMeta, ids: ReadonlyMap<string, string>, sameChat: boolean): MessageMeta {
  const copied = { ...meta }
  const reference = (id: string) => ids.get(id) ?? (sameChat ? id : undefined)
  if (meta.replyTo) copied.replyTo = reference(meta.replyTo)
  if (meta.choice) {
    const messageId = reference(meta.choice.messageId)
    copied.choice = messageId ? { ...meta.choice, messageId } : undefined
  }
  if (!sameChat) {
    // 新会话保留历史内容，但复制的消息没有自己的外部入站记录和投递位置。
    delete copied.clientMessageId
    delete copied.channelVoice
  }
  return interruptMessageTasks(copied, () => t('复制时原图片任务尚未完成'))
}

/** 预先分配 ID，消息上移后指向后续副本的引用也能正确改写。 */
function copyPath(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  chatId: string,
  parentId: string | null,
  path: MessageDTO[],
): string | null {
  const ids = new Map(path.map((message) => [message.id, newId()]))
  for (const m of path) {
    const id = ids.get(m.id)!
    tx.insert(messages)
      .values({
        id,
        chatId,
        parentId,
        role: m.role,
        content: m.content,
        status: m.status === 'streaming' ? 'aborted' : m.status,
        meta: copyMessageMeta(m.meta, ids, m.chatId === chatId),
        speakerId: m.speakerId,
        createdAt: m.createdAt,
      })
      .run()
    parentId = id
  }
  return parentId
}

/** 切到某个节点所在的分支。exact 为 true 时激活叶子就是这个节点本身（读档），否则是它子树里最新的叶子（同 swipe） */
export function activateMessage(chatId: string, messageId: string, exact = false): string {
  getChatRow(chatId)
  const nodes = loadTree(chatId)
  if (!nodes.some((m) => m.id === messageId)) throw notFound(t('消息'))
  if (isGenerating(chatId)) throw new HttpError(409, 'GENERATING', t('正在生成，稍后再切换'))
  const leafId = exact ? messageId : findLatestLeaf(buildChildrenMap(nodes), messageId)
  db.update(chats).set({ activeLeafId: leafId, updatedAt: Date.now() }).where(eq(chats.id, chatId)).run()
  emitServerEvent({ type: 'message:updated', message: loadMessage(leafId) })
  return leafId
}

export function moveMessage(chatId: string, messageId: string, direction: 'up' | 'down'): string {
  const chat = getChatRow(chatId)
  const path = loadPath(chat.activeLeafId)
  let index = path.findIndex((m) => m.id === messageId)
  if (index < 0) throw new HttpError(400, 'NOT_ON_PATH', t('只能移动当前分支上的消息'))
  if (direction === 'down') {
    if (index === path.length - 1) throw new HttpError(400, 'CANNOT_MOVE', t('已经是最后一条'))
    index++
  }
  const x = path[index]!
  const p = path[index - 1]
  if (!p) throw new HttpError(400, 'CANNOT_MOVE', t('已经是第一条'))
  if ([x, p].some((m) => m.role === 'tool' || m.meta.toolCalls))
    throw new HttpError(400, 'CANNOT_MOVE', t('工具调用和结果不能移动'))
  if (isGenerating(chatId) || [x, p].some((m) => m.status === 'streaming'))
    throw new HttpError(409, 'GENERATING', t('正在生成，稍后再移动'))
  return db.transaction((tx) => {
    const leafId = copyPath(tx, chatId, p.parentId, [x, p, ...path.slice(index + 1)])!
    tx.update(chats).set({ activeLeafId: leafId, updatedAt: Date.now() }).where(eq(chats.id, chatId)).run()
    return leafId
  })
}

export function excludeMessages(chatId: string, input: ExcludeMessagesInput): MessageDTO[] {
  const chat = getChatRow(chatId)
  const rows = db.select().from(messages).where(eq(messages.chatId, chatId)).all()
  const byId = new Map(rows.map((m) => [m.id, m]))
  const selection = input.messageIds.map((id) => {
    const message = byId.get(id)
    if (!message) throw notFound(t('消息'))
    return message
  })
  const selected = expandToolSelection(byId, selection, chat.activeLeafId)
  db.transaction((tx) => {
    for (const id of selected) {
      const row = byId.get(id)!
      const meta = { ...row.meta }
      if (input.excluded ? meta.excluded === true : !Object.hasOwn(meta, 'excluded')) continue
      if (input.excluded) meta.excluded = true
      else delete meta.excluded
      tx.update(messages).set({ meta }).where(eq(messages.id, id)).run()
    }
  })
  return [...selected].map(loadMessage).sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
}
