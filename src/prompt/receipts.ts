import type { DatabaseSync } from 'node:sqlite'
import { ancestors, segments } from '../chats/branch-path.ts'
import type { ChatCursor } from '../chats/store.ts'
import { floorOf } from '../play/floors.ts'
import type { PromptReport } from './compile.ts'
import { decodeReport, encodeReport } from './prefix.ts'

// Both views use the same public-message lifecycle. Only preset projections are portable to another chat.
function dialogueSchema(table: 'prompt_dialogue' | 'script_dialogue') {
  const identity =
    table === 'prompt_dialogue'
      ? 'preset TEXT NOT NULL REFERENCES prompt_presets(id) ON DELETE CASCADE'
      : 'binding TEXT NOT NULL'
  const index =
    table === 'prompt_dialogue' ? 'CREATE INDEX IF NOT EXISTS prompt_dialogue_preset ON prompt_dialogue(preset);' : ''
  return `
  CREATE TABLE IF NOT EXISTS ${table} (
    reply INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
    input_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    previous_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    ${identity},
    plugin TEXT NOT NULL, revision INTEGER NOT NULL,
    stamp TEXT NOT NULL, changes TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS ${table}_input ON ${table}(input_id);
  CREATE INDEX IF NOT EXISTS ${table}_previous ON ${table}(previous_id);
  ${index}
  -- A continuation appends to a reply without editing its input. Manual edits
  -- and reparenting also invalidate the reply's own view.
  CREATE TRIGGER IF NOT EXISTS invalidate_${table}
  AFTER UPDATE OF content, edited_at, parent_id ON messages BEGIN
    DELETE FROM ${table} WHERE input_id=OLD.id OR previous_id=OLD.id;
    DELETE FROM ${table} WHERE reply=OLD.id
      AND (NEW.parent_id IS NOT OLD.parent_id OR NEW.edited_at IS NOT OLD.edited_at);
  END;
`
}
export const scriptDialogueSchema = dialogueSchema('script_dialogue')

export const receiptSchema = `
  CREATE TABLE IF NOT EXISTS prompt_receipts(
    message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
    request INTEGER NOT NULL,
    included INTEGER NOT NULL,
    trigger TEXT NOT NULL,
    report TEXT NOT NULL,
    PRIMARY KEY(message_id, request)
  ) STRICT;
  ${dialogueSchema('prompt_dialogue')}
  CREATE INDEX IF NOT EXISTS prompt_history ON prompt_receipts(chat_id,message_id DESC,request DESC);
`

// Resolve the last successful generation on this branch. Counting is lazy: ordinary requests do not scan history.
export function lastPromptState(db: DatabaseSync, chat: ChatCursor) {
  if (!chat.leaf) return
  const args = { world: chat.worldId, chat: chat.id, leaf: chat.leaf }
  const row = db
    .prepare(`${segments} SELECT r.message_id,r.included,r.trigger, json_extract(r.report,'$.coverage.first') AS first FROM prompt_receipts r
    JOIN messages m ON m.id=r.message_id AND m.excluded=0
    WHERE r.chat_id=$chat AND EXISTS(SELECT 1 FROM selected WHERE r.message_id BETWEEN first_id AND last_id)
    ORDER BY r.message_id DESC,r.request DESC LIMIT 1`)
    .get(args)
  if (!row) return
  // 无首条 ID 的旧回执仅记录可见历史长度，沿父指针定位后再折算楼层。
  let first = typeof row.first === 'number' ? row.first : Number(row.message_id)
  if (typeof row.first !== 'number' && Number(row.included) > 0) {
    const start = db
      .prepare(`${ancestors()} SELECT m.id FROM path p CROSS JOIN messages m ON m.id=p.id
      WHERE m.chat_id=$chat AND m.excluded=0 LIMIT 1 OFFSET $offset`)
      .get({ ...args, leaf: first, offset: Number(row.included) })
    if (start) first = Number(start.id)
  }
  return { lastGenerationType: String(row.trigger), firstIncludedMessageId: floorOf(db, chat, first) }
}

export function saveReports(db: DatabaseSync, chat: number, id: number, reports: PromptReport[] | undefined) {
  if (!reports?.length) return
  const insert = db.prepare(`INSERT INTO prompt_receipts(message_id,chat_id,request,included,trigger,report)
    SELECT ?,?,coalesce(max(request),0)+1,?,?,? FROM prompt_receipts WHERE message_id=?`)
  for (const report of reports) insert.run(id, chat, report.includedMessages, report.trigger, encodeReport(report), id)
}

// Require a visible anchor even when looking up an earlier request. Branch siblings are never candidates.
export function readReports(db: DatabaseSync, chat: ChatCursor, id: number, previous = false, request = 1) {
  const rows = db
    .prepare(`${segments},
    anchor AS (
      SELECT id FROM messages WHERE chat_id=$chat AND id=$id AND excluded=0
        AND EXISTS(SELECT 1 FROM selected WHERE $id BETWEEN first_id AND last_id)
    ),
    target AS (
      SELECT r.message_id FROM anchor a CROSS JOIN prompt_receipts r JOIN messages m ON m.id=r.message_id
      WHERE r.chat_id=$chat AND r.message_id ${previous ? '<' : '='} a.id AND m.excluded=0
        AND EXISTS(SELECT 1 FROM selected WHERE r.message_id BETWEEN first_id AND last_id)
      ORDER BY r.message_id DESC,r.request DESC LIMIT 1
    )
    SELECT r.report FROM target t CROSS JOIN prompt_receipts r ON r.message_id=t.message_id
    WHERE r.chat_id=$chat ORDER BY r.request`)
    .all({ chat: chat.id, world: chat.worldId, leaf: chat.leaf, id })
  // Compare only after the visible anchor and its predecessor have both been validated.
  const current =
    previous && rows.length
      ? db
          .prepare(
            "SELECT json_extract(report,'$._prefix') tags FROM prompt_receipts WHERE message_id=? AND request=? AND chat_id=?",
          )
          .get(id, request, chat.id)?.tags
      : undefined
  return rows.map((row) => decodeReport(String(row.report), current))
}
