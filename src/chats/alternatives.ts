import type { DatabaseSync } from 'node:sqlite'
import { DomainError } from '../i18n/index.ts'
import { segments } from './branch-path.ts'
import type { ChatCursor } from './store.ts'

// 导入消息可能只有署名，不能把同层不同发言人的回复混在一起。
export const sameSpeaker = `s.chat_id=m.chat_id AND s.parent_id IS m.parent_id AND s.speaker_id IS m.speaker_id
  AND (m.speaker_id IS NOT NULL OR s.speaker_name IS m.speaker_name)
  AND s.role='assistant' AND s.kind IN ('dialogue','character')`

const alternatives = `FROM messages m CROSS JOIN messages s ON ${sameSpeaker}
  WHERE m.chat_id=$chat AND m.id=$anchor AND m.role='assistant' AND m.kind IN ('dialogue','character')
    AND EXISTS(SELECT 1 FROM chats c WHERE c.id=$chat AND c.world_id=$world)
    AND ($anchor=$leaf OR EXISTS(SELECT 1 FROM selected WHERE $anchor BETWEEN first_id AND last_id))`

export function listAlternatives(db: DatabaseSync, chat: ChatCursor, anchor: number) {
  const rows = db
    .prepare(`${segments} SELECT s.id,substr(s.content,1,120) AS preview,s.created_at AS createdAt,
    EXISTS(SELECT 1 FROM messages child WHERE child.chat_id=s.chat_id AND child.parent_id=s.id) AS more
    ${alternatives} ORDER BY s.id`)
    .all({ chat: chat.id, world: chat.worldId, anchor, leaf: chat.leaf })
  if (!rows.length) throw new DomainError('INVALID_CHAT_REPLY')
  return rows.map((row) => ({
    id: Number(row.id),
    preview: String(row.preview),
    createdAt: Number(row.createdAt),
    hasContinuation: Boolean(row.more),
  }))
}

// 只允许选择当前路径上的同级备选。复制时只需确认归属，无需加载正文。
export function requireAlternative(db: DatabaseSync, chat: ChatCursor, anchor: number, choice: number, body = false) {
  const row = db
    .prepare(`${segments} SELECT ${body ? 's.content,s.excluded' : '1'} ${alternatives} AND s.id=$choice`)
    .get({ chat: chat.id, world: chat.worldId, leaf: chat.leaf, anchor, choice })
  if (!row) throw new DomainError('INVALID_CHAT_REPLY')
  return row
}
