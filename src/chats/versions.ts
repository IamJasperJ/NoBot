import type { DatabaseSync } from 'node:sqlite'
import { Conflict, DomainError } from '../i18n/index.ts'
import { transaction, transactionToken } from '../storage/database.ts'
import type { ChatCursor } from './store.ts'
import { versionStateSql } from './version-state.ts'

export type VersionReason = 'manual' | 'edit' | 'messages' | 'subtree' | 'turn' | 'chat'
export const versionsPerChat = 20
export const versionsPerAccount = 200

// 插件可在一次事务中编辑多条消息。只保存批次开始时的版本，避免留下不可观察的中间状态。
const edits = new WeakMap<object, Map<number, number>>()
export function saveVersion(db: DatabaseSync, chat: ChatCursor, reason: VersionReason, focus = chat.leaf) {
  if (chat.leaf === null) throw new DomainError('CHAT_EMPTY')
  return transaction(db, () => {
    const token = reason === 'edit' ? transactionToken(db) : undefined
    const batch = token && edits.get(token)
    const previous = batch?.get(chat.id)
    if (previous !== undefined) return previous
    const result = db
      .prepare(`INSERT INTO chat_versions(world_id,chat_id,revision,created_at,reason,title,leaf,cutoff,preview,state)
      SELECT c.world_id,c.id,c.revision,?,?,c.title,c.active_leaf_id,(SELECT max(id) FROM messages WHERE chat_id=c.id),
      (SELECT substr(content,1,100) FROM messages WHERE chat_id=c.id AND id=?),${versionStateSql}
      FROM chats c WHERE id=? AND world_id=? AND revision=? AND active_leaf_id=?`)
      .run(Date.now(), reason, focus, chat.id, chat.worldId, chat.revision, chat.leaf)
    if (!result.changes) throw new Conflict('STALE_CHAT')
    db.prepare(
      'DELETE FROM chat_versions WHERE chat_id=? AND id<=(SELECT id FROM chat_versions WHERE chat_id=? ORDER BY id DESC LIMIT 1 OFFSET ?)',
    ).run(chat.id, chat.id, versionsPerChat)
    db.prepare(
      'DELETE FROM chat_versions WHERE id<=(SELECT id FROM chat_versions ORDER BY id DESC LIMIT 1 OFFSET ?)',
    ).run(versionsPerAccount)
    const id = Number(result.lastInsertRowid)
    if (token) edits.set(token, (batch ?? new Map()).set(chat.id, id))
    return id
  })
}

export function listVersions(db: DatabaseSync, world: number, chat?: number) {
  return db
    .prepare(`SELECT id,chat_id,created_at,revision,reason,title,preview,
    NOT EXISTS(SELECT 1 FROM chats c WHERE c.id=v.chat_id) AS deleted
    FROM chat_versions v WHERE world_id=? AND (? IS NULL OR chat_id=?) ORDER BY id DESC`)
    .all(world, chat ?? null, chat ?? null)
    .map((v) => ({
      id: Number(v.id),
      chatId: Number(v.chat_id),
      createdAt: Number(v.created_at),
      revision: Number(v.revision),
      reason: v.reason as VersionReason,
      title: String(v.title),
      preview: String(v.preview),
      deleted: Boolean(v.deleted),
    }))
}

export function versionFor(db: DatabaseSync, world: number, id: number) {
  const row = db.prepare('SELECT chat_id,leaf,cutoff,title FROM chat_versions WHERE world_id=? AND id=?').get(world, id)
  if (!row) throw new DomainError('CHAT_VERSION_NOT_FOUND')
  return { chat: Number(row.chat_id), leaf: Number(row.leaf), cutoff: Number(row.cutoff), title: String(row.title) }
}

// 预览只沿旧版本的父指针读取一页纯文本，不执行宏、正则、脚本或工具。
export function previewVersion(db: DatabaseSync, world: number, version: number) {
  const { chat, leaf } = versionFor(db, world, version)
  const read =
    db.prepare(`SELECT parent_id,speaker_name,role,excluded,substr(content,1,4000) AS text,length(content)>4000 AS more
    FROM (SELECT * FROM version_messages WHERE chat_id=$chat AND id=$id AND version>=$version ORDER BY version LIMIT 1)
    UNION ALL SELECT parent_id,speaker_name,role,excluded,substr(content,1,4000),length(content)>4000
      FROM messages WHERE chat_id=$chat AND id=$id LIMIT 1`)
  const messages = []
  let id: number | null = leaf
  while (id !== null && messages.length < 30) {
    const row: ReturnType<typeof read.get> = read.get({ chat, id, version })
    if (!row) throw new DomainError('HISTORY_WRITE_FAILED')
    messages.push({
      id,
      name: row.speaker_name === null ? null : String(row.speaker_name),
      role: String(row.role),
      excluded: Boolean(row.excluded),
      text: String(row.text),
      more: Boolean(row.more),
    })
    id = row.parent_id === null ? null : Number(row.parent_id)
  }
  return { messages: messages.reverse(), truncated: id !== null }
}

// 旧版本可能依赖更新版本记录的旧值。只按时间从最早的一端清理，保留并发产生的新版本。
export function forgetVersions(db: DatabaseSync, world: number, chat: number, through: number) {
  return transaction(db, () => {
    if (versionFor(db, world, through).chat !== chat) throw new DomainError('CHAT_VERSION_NOT_FOUND')
    db.prepare('DELETE FROM chat_versions WHERE world_id=? AND chat_id=? AND id<=?').run(world, chat, through)
  })
}
