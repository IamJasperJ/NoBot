import type { DatabaseSync } from 'node:sqlite'
import type { FileSummary, TextFile } from '../../shared/text-files.ts'

// Decode bodies only for a selected history window. Timeline pages transfer names and sizes.
export const fileColumn = `CASE WHEN m.role='user' AND m.excluded=0 THEN
  (SELECT json_extract(x.data,'$.nobot_files') FROM message_metadata x WHERE x.message_id=m.id) END AS text_files`
export const fileSummaryColumn = `CASE WHEN m.role='user' THEN
  (SELECT json_group_array(json_object('name',f.value->>'name','excluded',f.value->>'excluded',
      'bytes',length(CAST(f.value->>'text' AS BLOB))) ORDER BY f.key)
   FROM message_metadata x CROSS JOIN json_each(x.data,'$.nobot_files') f WHERE x.message_id=m.id) END AS file_info`
export function fileSummaries(value: unknown): { files?: FileSummary[] } {
  if (typeof value !== 'string' || value === '[]') return {}
  const files: FileSummary[] = JSON.parse(value)
  for (const file of files) file.excluded = !!file.excluded
  return { files }
}

// Follow appendFileContent after message regex and before token measurement.
// Files are literal user data, never macro templates or commands.
export function withFiles(text: string, files?: TextFile[]) {
  return files
    ? files
        .filter((file) => !file.excluded)
        .map((file) => file.text)
        .concat(text)
        .join('\n\n')
    : text
}

// The edit transaction owns this temporary set. Walk descendants once, stopping at the last
// relevant anchor. Unlike a text edit, changing a file must not replay caption macros or edit regex.
export function invalidateFileInput(db: DatabaseSync, chat: number, root: number) {
  db.exec('CREATE TEMP TABLE IF NOT EXISTS file_dependents(id INTEGER PRIMARY KEY)')
  const affected = db
    .prepare(`WITH RECURSIVE anchors(id) AS MATERIALIZED (
    SELECT message_id FROM story_summaries WHERE chat_id=$chat AND message_id>=$root AND text IS NOT NULL
    UNION SELECT message_id FROM variable_changes WHERE chat_id=$chat AND message_id>=$root AND generated
    UNION SELECT a.message_id FROM lore_activations a CROSS JOIN messages m ON m.id=a.message_id
      WHERE m.chat_id=$chat AND a.message_id BETWEEN $root AND (SELECT max(id) FROM messages WHERE chat_id=$chat)
  ), branch(id) AS (
    SELECT $root WHERE EXISTS (SELECT 1 FROM anchors)
    UNION ALL SELECT m.id FROM branch b CROSS JOIN messages m
      WHERE m.chat_id=$chat AND m.parent_id=b.id AND m.id<=(SELECT max(id) FROM anchors)
  ) INSERT INTO file_dependents SELECT id FROM branch WHERE id IN (SELECT id FROM anchors)`)
    .run({ chat, root })
  if (!affected.changes) return
  db.exec(`INSERT OR IGNORE INTO summary_reviews(message_id)
    SELECT message_id FROM story_summaries WHERE message_id IN (SELECT id FROM file_dependents) AND text IS NOT NULL;
    DELETE FROM lore_activations WHERE message_id IN (SELECT id FROM file_dependents);`)
  db.prepare(`DELETE FROM variable_changes WHERE chat_id=? AND generated
    AND message_id IN (SELECT id FROM file_dependents)`).run(chat)
  db.exec('DELETE FROM temp.file_dependents')
}
