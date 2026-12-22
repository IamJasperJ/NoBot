import type { GroupDTO, MessageDTO, MessageMeta, MessageRole, MessageStatus } from '@nobot/shared'
import { and, asc, eq, isNull } from 'drizzle-orm'
import { db, sqlite } from '../db/client'
import { type ChatRow, characters, chats, groupMembers, groups } from '../db/schema'
import { notFound } from '../errors'
import { t } from '../i18n'
import { avatarUrl } from '../lib/files'

// ---------------------------------------------------------------------------
// 消息树查询：用递归 CTE 从叶子沿 parent_id 往上走，一条 SQL 拿到整条路径。
// swipe 序号用子查询现算：同一个父节点下 id 不大于自己的兄弟有几个。
// 有 (chat_id, parent_id) 索引，5000 条消息也是毫秒级。
// ---------------------------------------------------------------------------

interface PathRow {
  id: string
  chat_id: string
  parent_id: string | null
  role: MessageRole
  content: string
  status: MessageStatus
  meta: string
  speaker_id: string | null
  created_at: number
  swipe_index: number
  swipe_count: number
}

// 用到时才预编译：模块加载时数据库迁移可能还没跑，表还不存在
const pathQuery = () =>
  sqlite.query<PathRow, { start: string; limit: number }>(`
  WITH RECURSIVE path(id, parent_id, depth) AS (
    SELECT id, parent_id, 0 FROM messages WHERE id = $start
    UNION ALL
    SELECT m.id, m.parent_id, p.depth + 1
    FROM messages m JOIN path p ON m.id = p.parent_id
    WHERE p.depth + 1 < $limit
  )
  SELECT m.*,
    (SELECT count(*) FROM messages s WHERE s.chat_id = m.chat_id AND s.parent_id IS m.parent_id AND s.id <= m.id) AS swipe_index,
    (SELECT count(*) FROM messages s WHERE s.chat_id = m.chat_id AND s.parent_id IS m.parent_id) AS swipe_count
  FROM path JOIN messages m ON m.id = path.id
  ORDER BY path.depth DESC
`)

function rowToDTO(r: PathRow): MessageDTO {
  return {
    id: r.id,
    chatId: r.chat_id,
    parentId: r.parent_id,
    role: r.role,
    content: r.content,
    status: r.status,
    meta: JSON.parse(r.meta),
    speakerId: r.speaker_id,
    createdAt: r.created_at,
    swipeIndex: r.swipe_index,
    swipeCount: r.swipe_count,
  }
}

/** 从 startId 往上取最多 limit 条消息，按从旧到新排列 */
export function loadPath(startId: string | null, limit = Number.MAX_SAFE_INTEGER): MessageDTO[] {
  if (!startId) return []
  return pathQuery().all({ start: startId, limit }).map(rowToDTO)
}

/** 取单条消息（带 swipe 信息） */
export function loadMessage(id: string): MessageDTO {
  const msg = loadPath(id, 1)[0]
  if (!msg) throw notFound(t('消息'))
  return msg
}

/** 跑团状态 = 激活路径上每条消息先合并 varsPatch，再合并 varsManual（值为 null 表示删除） */
export function computeVars(
  path: { role: MessageRole; meta: MessageMeta }[],
  base: Record<string, unknown> = {},
): Record<string, unknown> {
  const vars: Record<string, unknown> = { ...base }
  for (const m of path) {
    for (const patch of [m.meta.varsPatch, m.meta.varsManual]) {
      for (const [k, v] of Object.entries(patch ?? {})) {
        if (v === null) delete vars[k]
        else vars[k] = v
      }
    }
  }
  return vars
}

/** 群组信息（会话页需要成员的名字和头像来显示发言人） */
export function loadGroupDTO(groupId: string): GroupDTO {
  const g = db
    .select()
    .from(groups)
    .where(and(eq(groups.id, groupId), isNull(groups.deletedAt)))
    .get()
  if (!g) throw notFound(t('群组'))
  const members = db
    .select({ member: groupMembers, character: characters })
    .from(groupMembers)
    .innerJoin(characters, eq(characters.id, groupMembers.characterId))
    .where(and(eq(groupMembers.groupId, groupId), isNull(characters.deletedAt)))
    .orderBy(asc(groupMembers.position))
    .all()
  return {
    id: g.id,
    name: g.name,
    activation: g.activation,
    generationMode: g.generationMode,
    allowSelfResponses: g.allowSelfResponses,
    autoMode: g.autoMode,
    scenarioOverride: g.scenarioOverride,
    defaultBackgroundId: g.defaultBackgroundId,
    members: members.map(({ member, character }) => ({
      characterId: character.id,
      name: character.name,
      avatarUrl: avatarUrl(character.avatarFile, character.updatedAt),
      muted: member.muted,
      talkativeness: character.talkativeness,
    })),
    updatedAt: g.updatedAt,
  }
}

export function getChatRow(id: string): ChatRow {
  const row = db.select().from(chats).where(eq(chats.id, id)).get()
  if (!row || !ownerAvailable(row)) throw notFound(t('会话'))
  return row
}

/** 回收站中的主人仍保留会话，但普通读取不能再访问它们。 */
function ownerAvailable(row: ChatRow): boolean {
  if (row.characterId)
    return !!db
      .select({ id: characters.id })
      .from(characters)
      .where(and(eq(characters.id, row.characterId), isNull(characters.deletedAt)))
      .get()
  if (row.groupId)
    return !!db
      .select({ id: groups.id })
      .from(groups)
      .where(and(eq(groups.id, row.groupId), isNull(groups.deletedAt)))
      .get()
  return false
}
