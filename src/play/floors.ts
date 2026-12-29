import type { DatabaseSync } from 'node:sqlite'
import { ancestors, branchRanges, segments } from '../chats/branch-path.ts'
import type { ChatCursor } from '../chats/store.ts'
import { DomainError } from '../i18n/index.ts'

export type Selection = ({ id: number } | { start: number; end: number } | { last: true }) & { name?: string }

export function selection(range: string, name?: string, id?: string): Selection {
  if (id !== undefined) {
    if (range || !/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id)))
      throw new DomainError('INVALID_MESSAGE_RANGE')
    return { id: Number(id), name }
  }
  if (!range) return { last: true, name }
  const match = /^(\d+)(?:-(\d+))?$/.exec(range)
  const start = Number(match?.[1])
  const end = Number(match?.[2] ?? start)
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start || end - start >= 10000)
    throw new DomainError('INVALID_MESSAGE_RANGE')
  return { start, end, name }
}

// 对外楼层中的隐藏消息只占位置。可见历史的长度和提示词深度由 transcript 独立计算。
export function floorCount(db: DatabaseSync, chat: ChatCursor) {
  if (chat.leaf === null) return 0
  return Number(
    db
      .prepare(`${segments} SELECT count(*) n FROM selected s CROSS JOIN messages m
    WHERE m.chat_id=$chat AND m.id BETWEEN s.first_id AND s.last_id AND m.kind<>'comment'`)
      .get({ world: chat.worldId, chat: chat.id, leaf: chat.leaf })!.n,
  )
}

export function floorOf(db: DatabaseSync, chat: ChatCursor, id: number) {
  if (!chat.leaf) return
  const row = db
    .prepare(`${segments} SELECT count(*) n FROM selected s CROSS JOIN messages m
    WHERE m.chat_id=$chat AND m.id BETWEEN s.first_id AND min(s.last_id,$first)
      AND m.kind<>'comment' HAVING max(m.id)=$first`)
    .get({ world: chat.worldId, chat: chat.id, leaf: chat.leaf, first: id })
  if (row) return Number(row.n) - 1
}

// 按索引顺序读取片段，仅对整段跳过的记录计数，不对全部历史排序。
function slice(db: DatabaseSync, chat: ChatCursor, start: number, count: number) {
  const from = `FROM messages WHERE chat_id=? AND id BETWEEN ? AND ? AND kind<>'comment'`
  const page = db.prepare(`SELECT id,speaker_name,role ${from} ORDER BY id LIMIT ? OFFSET ?`)
  const size = db.prepare(`SELECT count(*) n ${from}`)
  const rows: ReturnType<typeof page.all> = []
  for (const { first, last } of branchRanges(db, chat)) {
    const chunk = page.all(chat.id, first, last, count - rows.length, start)
    if (!chunk.length && start) {
      start -= Number(size.get(chat.id, first, last)!.n)
      continue
    }
    start = 0
    rows.push(...chunk)
    if (rows.length === count) break
  }
  return rows
}

// 隐藏消息保留楼层以便恢复。排除私密批注，先定位楼层再筛选署名。
export function locate(db: DatabaseSync, chat: ChatCursor, target: Selection) {
  const params = { world: chat.worldId, chat: chat.id, leaf: chat.leaf }
  const count = 'start' in target ? target.end - target.start + 1 : 1
  const rows =
    'last' in target
      ? db
          .prepare(`${ancestors()} SELECT m.id,m.speaker_name,m.role FROM path p CROSS JOIN messages m
          ON m.id=p.id WHERE m.chat_id=$chat AND m.kind<>'comment' LIMIT 1`)
          .all(params)
      : 'id' in target
        ? db
            .prepare(`${segments} SELECT id,speaker_name,role FROM messages WHERE chat_id=$chat AND id=$id
            AND kind<>'comment' AND EXISTS(SELECT 1 FROM selected WHERE $id BETWEEN first_id AND last_id)`)
            .all({ ...params, id: target.id })
        : slice(db, chat, target.start, count)
  if (rows.length !== count) throw new DomainError('MESSAGE_UNAVAILABLE')
  const ids = rows
    .filter((r) => !target.name || (r.speaker_name ?? (r.role === 'user' ? 'User' : 'NoBot')) === target.name)
    .map((r) => Number(r.id))
  if (!ids.length) throw new DomainError('MESSAGE_UNAVAILABLE')
  return ids
}
