import type { DatabaseSync } from 'node:sqlite'
import type { Removal, RemovalPreview } from '../../shared/removal.ts'
import type { HookBus } from '../hooks/bus.ts'
import { Conflict, DomainError } from '../i18n/index.ts'
import { transaction } from '../storage/database.ts'
import { segments } from './branch-path.ts'
import { advanceChat } from './selection.ts'
import type { ChatCursor } from './store.ts'
import { saveVersion } from './versions.ts'

export type RemovalTarget = Removal | { mode: 'turn'; id: number }
export type RemovalResult = { cursor: ChatCursor; deselected?: boolean; root?: number }

const subtree = `WITH RECURSIVE removed(id) AS (
  SELECT $root UNION ALL
  SELECT m.id FROM removed r CROSS JOIN messages m ON m.chat_id=$chat AND m.parent_id=r.id
)`

function scope(chat: ChatCursor) {
  return { world: chat.worldId, chat: chat.id, leaf: chat.leaf }
}

// Validate the batch together, then walk back over selected tail messages to find the new active leaf.
function selection(db: DatabaseSync, chat: ChatCursor, target: Exclude<RemovalTarget, { mode: 'chat' }>) {
  const ids = target.mode === 'messages' ? target.ids : [target.id]
  const rows = db
    .prepare(`${segments} SELECT m.id,m.parent_id FROM json_each($ids) i
    CROSS JOIN messages m ON m.id=i.value AND m.chat_id=$chat
    WHERE EXISTS(SELECT 1 FROM selected WHERE m.id BETWEEN first_id AND last_id) ORDER BY m.id DESC`)
    .all({ ...scope(chat), ids: JSON.stringify(ids) })
  if (!rows.length || rows.length !== ids.length) throw new DomainError('MESSAGE_OFF_PATH')
  let leaf = chat.leaf
  for (const row of rows) {
    if (target.mode !== 'messages' || leaf === row.id) leaf = row.parent_id === null ? null : Number(row.parent_id)
  }
  const first = rows.at(-1)!
  return { root: Number(first.id), leaf, startsAtRoot: first.parent_id === null }
}

export function removalPreview(db: DatabaseSync, chat: ChatCursor, target: Removal): RemovalPreview {
  const { revision } = chat
  const root = target.mode === 'chat' ? 0 : selection(db, chat, target).root
  if (target.mode === 'messages') return { count: target.ids.length, offPath: 0, revision }
  const totals = db
    .prepare(`${segments}
    SELECT (SELECT count(*) FROM selected s CROSS JOIN messages m
      ON m.chat_id=$chat AND m.id BETWEEN max(s.first_id,$root) AND s.last_id) AS active,
      (SELECT count(*) FROM messages WHERE chat_id=$chat AND id>=$root) AS remaining
    FROM chats WHERE id=$chat AND world_id=$world AND revision=$revision AND active_leaf_id IS $leaf`)
    .get({ ...scope(chat), root, revision })
  if (!totals) throw new Conflict('STALE_CHAT')
  const onPath = Number(totals.active)
  // Count linear paths using the index. Traverse the subtree only when other branches exist.
  let count = Number(totals.remaining)
  if (root && count > onPath)
    count = Number(db.prepare(`${subtree} SELECT count(*) AS n FROM removed`).get({ root, chat: chat.id })!.n)
  return { count, offPath: count - onPath, revision }
}

// Walk the affected subtree once to record new parents and turn offsets without copying message or tool data.
function splice(db: DatabaseSync, chat: number, root: number, ids: number[]) {
  const args = { chat, root, ids: JSON.stringify(ids) }
  // SQLite blocks DROP TABLE during exports. Reuse a temporary table and clear it within the transaction.
  db.exec(
    'CREATE TEMP TABLE IF NOT EXISTS removal_effects(id INTEGER PRIMARY KEY,parent INTEGER,moved INTEGER,delta INTEGER)',
  )
  db.prepare(`WITH RECURSIVE affected(id,parent,removed,moved,delta) AS (
    SELECT id,parent_id,1,0,role='user' FROM messages WHERE chat_id=$chat AND id=$root
    UNION ALL
    SELECT m.id,CASE WHEN a.removed THEN a.parent ELSE a.id END,
      m.id IN (SELECT value FROM json_each($ids)),a.removed,
      a.delta+(m.role='user' AND m.id IN (SELECT value FROM json_each($ids)))
    FROM affected a CROSS JOIN messages m ON m.chat_id=$chat AND m.parent_id=a.id
  ) INSERT INTO removal_effects SELECT id,parent,moved,delta FROM affected WHERE NOT removed`).run(args)
  db.prepare(`UPDATE messages SET parent_id=(SELECT parent FROM removal_effects WHERE id=messages.id)
    WHERE chat_id=? AND id IN (SELECT id FROM removal_effects WHERE moved)`).run(chat)
  db.prepare('DELETE FROM messages WHERE chat_id=? AND id IN (SELECT value FROM json_each(?))').run(chat, args.ids)
  // Start a new segment only if the new parent is no longer the immediately preceding message in this chat.
  db.prepare(`INSERT INTO story_segments(chat_id,first_id)
    SELECT $chat,a.id FROM removal_effects a WHERE a.moved AND (a.parent IS NULL OR
    a.parent IS NOT (SELECT max(id) FROM messages WHERE chat_id=$chat AND id<a.id)) ON CONFLICT DO NOTHING`).run({
    chat,
  })
  db.exec(`UPDATE message_turns SET turn=turn-a.delta FROM removal_effects a
      WHERE a.delta>0 AND message_id=a.id;
    DELETE FROM story_summaries WHERE message_id IN (SELECT id FROM removal_effects);
    DELETE FROM lore_activations WHERE message_id IN (SELECT id FROM removal_effects);`)
  db.prepare(`DELETE FROM variable_changes WHERE chat_id=? AND generated
    AND message_id IN (SELECT id FROM removal_effects)`).run(chat)
  db.exec('DELETE FROM temp.removal_effects')
}

export function applyRemoval(
  db: DatabaseSync,
  chat: ChatCursor,
  target: RemovalTarget,
  retention: 'save' | 'purge' = 'save',
): RemovalResult {
  return transaction(db, () => {
    if (target.mode === 'chat') {
      if (retention === 'purge')
        db.prepare('DELETE FROM chat_versions WHERE world_id=? AND chat_id=?').run(chat.worldId, chat.id)
      else if (chat.leaf !== null) saveVersion(db, chat, 'chat')
      const cursor = advanceChat(db, chat, null)
      db.prepare('DELETE FROM messages WHERE chat_id=?').run(chat.id)
      const deleted = db
        .prepare('DELETE FROM chats WHERE id=? AND world_id=? RETURNING selected')
        .get(chat.id, chat.worldId)
      return { cursor, deselected: !!deleted?.selected }
    }
    let { root, leaf, startsAtRoot } = selection(db, chat, target)
    // Undoing a turn may select a sibling reply. Removing messages or a subtree preserves the preceding story.
    if (target.mode === 'turn' && leaf !== null) {
      const question = db
        .prepare(`SELECT parent_id,(SELECT max(id) FROM messages WHERE chat_id=$chat AND parent_id=$leaf AND id<>$root) AS sibling
        FROM messages WHERE chat_id=$chat AND id=$leaf AND role='user' AND kind='dialogue'`)
        .get({ chat: chat.id, leaf, root })
      if (question) {
        if (question.sibling !== null) leaf = Number(question.sibling)
        else {
          root = leaf
          leaf = question.parent_id === null ? null : Number(question.parent_id)
          startsAtRoot = leaf === null
        }
      }
    }
    if (leaf === null) {
      const alternative =
        target.mode === 'messages'
          ? db
              .prepare(
                'SELECT max(id) AS id FROM messages WHERE chat_id=? AND id NOT IN (SELECT value FROM json_each(?))',
              )
              .get(chat.id, JSON.stringify(target.ids))
          : db
              .prepare('SELECT max(id) AS id FROM messages WHERE chat_id=? AND parent_id IS NULL AND id<>?')
              .get(chat.id, root)
      if (alternative?.id) leaf = Number(alternative.id)
    }
    saveVersion(db, chat, target.mode, root)
    const cursor = advanceChat(db, chat, leaf)
    if (target.mode === 'messages') splice(db, chat.id, root, target.ids)
    else
      db.prepare(`${subtree} DELETE FROM messages WHERE chat_id=$chat AND id IN (SELECT id FROM removed)`).run({
        root,
        chat: chat.id,
      })
    if (startsAtRoot)
      db.prepare(`${segments} UPDATE chats SET title=coalesce((
      SELECT coalesce(nullif(substr(m.content,1,40),''),'🖼️') FROM selected s CROSS JOIN messages m ON m.chat_id=$chat
      AND m.id BETWEEN s.first_id AND s.last_id WHERE m.role='user' AND m.kind='dialogue' AND m.excluded=0
      ORDER BY m.id LIMIT 1),'新会话') WHERE id=$chat AND custom_title=0`).run(scope(cursor))
    return { cursor, root }
  })
}

export function publishRemoval(hooks: HookBus, target: RemovalTarget, { cursor, deselected, root }: RemovalResult) {
  const { worldId, id: chatId, revision, leaf } = cursor
  hooks.emit('chat.changed', {
    worldId,
    chatId,
    revision,
    leaf,
    ...(target.mode === 'chat'
      ? { change: 'deleted' }
      : target.mode === 'messages'
        ? { change: 'messagesRemoved', messageIds: target.ids }
        : { change: 'truncated', messageId: root }),
  })
  if (deselected) hooks.emit('chat.selected', { worldId, chatId: null })
}
