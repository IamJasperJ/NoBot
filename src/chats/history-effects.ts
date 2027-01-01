import type { DatabaseSync } from 'node:sqlite'

// A splice has already collected its surviving descendants. Ordinary edits only need
// the affected anchors. A continuation extends a childless leaf, preserving previous
// variable writes and replacing its lore record with the merged activation clock.
type Change = { kind: 'edit' | 'continue'; id: number } | { kind: 'splice' }

export function invalidateHistory(db: DatabaseSync, chat: number, change: Change) {
  if (change.kind === 'edit' && !collectAnchors(db, chat, change.id)) return
  const ids =
    change.kind === 'splice'
      ? 'SELECT id FROM removal_effects'
      : change.kind === 'continue'
        ? 'SELECT ?'
        : 'SELECT id FROM history_effects'
  const args = change.kind === 'continue' ? [change.id] : []
  db.prepare(`INSERT OR IGNORE INTO summary_reviews(message_id)
    SELECT message_id FROM story_summaries WHERE message_id IN (${ids}) AND text IS NOT NULL`).run(...args)
  db.prepare(`DELETE FROM lore_activations WHERE message_id IN (${ids})`).run(...args)
  db.prepare(`DELETE FROM plugin_context_records WHERE chat_id=? AND message_id IN (${ids})`).run(chat, ...args)
  if (change.kind !== 'continue')
    db.prepare(`DELETE FROM variable_changes WHERE chat_id=? AND generated AND message_id IN (${ids})`).run(chat)
  if (change.kind === 'edit') db.exec('DELETE FROM temp.history_effects')
}

// Walk one subtree, stopping at the last dependent anchor. The temporary set belongs
// to the caller's write transaction and is rolled back together with the message edit.
function collectAnchors(db: DatabaseSync, chat: number, root: number) {
  db.exec('CREATE TEMP TABLE IF NOT EXISTS history_effects(id INTEGER PRIMARY KEY)')
  return db
    .prepare(`WITH RECURSIVE anchors(id) AS MATERIALIZED (
    SELECT message_id FROM story_summaries s WHERE chat_id=$chat AND message_id>=$root AND text IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM summary_reviews WHERE message_id=s.message_id)
    UNION SELECT message_id FROM variable_changes WHERE chat_id=$chat AND message_id>=$root AND generated
    UNION SELECT message_id FROM plugin_context_records WHERE chat_id=$chat AND message_id>=$root
    UNION SELECT a.message_id FROM lore_activations a CROSS JOIN messages m ON m.id=a.message_id
      WHERE m.chat_id=$chat AND a.message_id BETWEEN $root AND (SELECT max(id) FROM messages WHERE chat_id=$chat)
  ), branch(id) AS (
    SELECT $root WHERE EXISTS (SELECT 1 FROM anchors)
    UNION ALL SELECT m.id FROM branch b CROSS JOIN messages m
      WHERE m.chat_id=$chat AND m.parent_id=b.id AND m.id<=(SELECT max(id) FROM anchors)
  ) INSERT INTO history_effects SELECT id FROM branch WHERE id IN (SELECT id FROM anchors)`)
    .run({ chat, root }).changes
}
