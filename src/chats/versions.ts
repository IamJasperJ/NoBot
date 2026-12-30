import type { DatabaseSync } from 'node:sqlite'
import { Conflict, DomainError } from '../i18n/index.ts'
import { transaction, transactionToken } from '../storage/database.ts'
import type { ChatCursor } from './store.ts'

export type VersionReason = 'manual' | 'edit' | 'messages' | 'subtree' | 'turn' | 'chat'
export const versionsPerChat = 20
export const versionsPerAccount = 200

// 快照仅复制会话级设置和稀疏的关联记录。正文和工具结果采用写时复制，图片只引用本账号的素材。
const state = `json_object(
  'prompts',(SELECT entries FROM chat_prompt_sets WHERE chat_id=c.id),
  'injections',(SELECT data FROM chat_injections WHERE chat_id=c.id),
  'scene', c.scene, 'mode', c.mode, 'self',c.self_replies,'sync',c.sync_world_time,
  'note',c.author_note,'quick',c.quick_replies,'model',c.model,'preset',c.prompt_preset,
  'group', (SELECT group_id FROM group_sessions WHERE chat_id=c.id),
  'generation',(SELECT generation FROM chat_group_settings WHERE chat_id=c.id),
  'grouped', EXISTS(SELECT 1 FROM group_chats WHERE chat_id=c.id),
  'cast',(SELECT json_group_array(json_object('id',id,'card',character_id,'role',controller,
    'patch',overrides,'position',position,'muted',muted) ORDER BY rowid) FROM chat_participants WHERE chat_id=c.id),
  'retired',(SELECT json_group_array(id) FROM retired_speakers WHERE chat_id=c.id),
  'marks',(SELECT json_group_array(json_array(message_id,name,updated_at)) FROM checkpoints WHERE chat_id=c.id),
  'summaries',(SELECT json_group_array(json_array(message_id,text,updated_at)) FROM story_summaries WHERE chat_id=c.id),
  'variables',(SELECT json_group_array(json_array(v.message_id,v.character_id,v.name,v.value,v.generated,j.name IS NOT NULL))
    FROM variable_changes v LEFT JOIN variable_json j ON j.chat_id=v.chat_id AND j.anchor=coalesce(v.message_id,0)
    AND j.actor=coalesce(v.character_id,'') AND j.name=v.name WHERE v.chat_id=c.id),
  'documents',(SELECT json_group_array(json_array(d.message_id,d.version,d.data))
    FROM variable_documents d INDEXED BY variable_documents_by_message CROSS JOIN messages m ON m.id=d.message_id
    WHERE d.scope='message' AND m.chat_id=c.id AND d.message_id BETWEEN
      (SELECT min(id) FROM messages WHERE chat_id=c.id) AND (SELECT max(id) FROM messages WHERE chat_id=c.id)),
  'illustrations',(SELECT json_group_array(json_array(i.message_id,i.image_id,i.active) ORDER BY i.rowid)
    FROM message_illustrations i CROSS JOIN messages m ON m.id=i.message_id WHERE m.chat_id=c.id
    AND i.message_id BETWEEN (SELECT min(id) FROM messages WHERE chat_id=c.id) AND (SELECT max(id) FROM messages WHERE chat_id=c.id)),
  'pictures',(SELECT json_group_array(json_object('anchor',anchor_id,'attached',message_id IS NOT NULL,
    'plugin',plugin_id,'action',action_id,'time',created_at,'rounds',rounds,'selected',selected))
    FROM generated_images WHERE chat_id=c.id),
  'books',(SELECT json_group_array(book_id ORDER BY rowid) FROM lorebook_links WHERE chat_id=c.id),
  'patches',(SELECT json_group_array(json_array(book_id,entry_id,kind,patch,updated_at) ORDER BY rowid)
    FROM lorebook_overrides WHERE chat_id=c.id),
  'events',(SELECT json_group_array(json_array(a.message_id,a.turn,a.entries))
    FROM lore_activations a CROSS JOIN messages m ON m.id=a.message_id WHERE m.chat_id=c.id
      AND a.message_id BETWEEN (SELECT min(id) FROM messages WHERE chat_id=c.id) AND (SELECT max(id) FROM messages WHERE chat_id=c.id)),
  'lore',(SELECT json_group_array(json_array(id,definition,updated_at) ORDER BY rowid)
    FROM lore WHERE world_id=c.world_id AND chat_id=c.id),
  'presetRegex',(SELECT json_group_array(json_array(preset_id,fingerprint,enabled)) FROM preset_regex WHERE chat_id=c.id),
  'cardRegex',(SELECT json_group_array(json_array(character_id,fingerprint,enabled)) FROM card_regex WHERE chat_id=c.id),
  'regex',(SELECT rules FROM regex_rules WHERE chat_id=c.id),
  'paused',EXISTS(SELECT 1 FROM regex_paused WHERE chat_id=c.id)
)`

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
      (SELECT substr(content,1,100) FROM messages WHERE chat_id=c.id AND id=?),${state}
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
