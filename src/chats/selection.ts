import type { DatabaseSync } from 'node:sqlite'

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
