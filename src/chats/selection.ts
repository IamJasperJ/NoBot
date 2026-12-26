import type { DatabaseSync } from 'node:sqlite'
import { Conflict } from '../i18n/index.ts'
import type { ChatCursor } from './store.ts'

// All writes, including worker jobs, check the same revision and active leaf before changing a branch.
export function advanceChat(db: DatabaseSync, chat: ChatCursor, leaf: number | null): ChatCursor {
  const update = db
    .prepare(`UPDATE chats SET active_leaf_id = ?, updated_at = ?, revision = revision + 1
    WHERE id = ? AND world_id = ? AND revision = ? AND active_leaf_id IS ?`)
    .run(leaf, Date.now(), chat.id, chat.worldId, chat.revision, chat.leaf)
  if (!update.changes) throw new Conflict('STALE_CHAT')
  return { ...chat, leaf, revision: chat.revision + 1 }
}

// Callers validate the target and wrap both updates in the same transaction.
// Preserve each world's selected chat when the player switches worlds.
export function selectWorld(db: DatabaseSync, worldId: number) {
  db.prepare('UPDATE worlds SET selected=0 WHERE selected=1 AND id<>?').run(worldId)
  return Boolean(db.prepare('UPDATE worlds SET selected=1 WHERE id=? AND selected=0').run(worldId).changes)
}

export function selectChat(db: DatabaseSync, worldId: number, chatId: number | null) {
  const cleared = db
    .prepare('UPDATE chats SET selected=0 WHERE selected=1 AND world_id=? AND id IS NOT ?')
    .run(worldId, chatId)
  const selected =
    chatId !== null &&
    db.prepare('UPDATE chats SET selected=1 WHERE id=? AND world_id=? AND selected=0').run(chatId, worldId).changes
  return Boolean(cleared.changes || selected)
}
