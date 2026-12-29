import type { DatabaseSync } from 'node:sqlite'
import { segments } from '../chats/branch-path.ts'
import type { ChatCursor } from '../chats/store.ts'
import type { PromptReport } from './compile.ts'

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
  CREATE TABLE IF NOT EXISTS prompt_dialogue (
    reply INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
    input_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    previous_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    preset TEXT NOT NULL REFERENCES prompt_presets(id) ON DELETE CASCADE,
    plugin TEXT NOT NULL, revision INTEGER NOT NULL,
    stamp TEXT NOT NULL, changes TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS prompt_dialogue_input ON prompt_dialogue(input_id);
  CREATE INDEX IF NOT EXISTS prompt_dialogue_previous ON prompt_dialogue(previous_id);
  CREATE INDEX IF NOT EXISTS prompt_dialogue_preset ON prompt_dialogue(preset);
  -- A continuation appends to a reply without editing its input. Manual edits
  -- and reparenting also invalidate the reply's own view.
  CREATE TRIGGER IF NOT EXISTS invalidate_prompt_dialogue
  AFTER UPDATE OF content, edited_at, parent_id ON messages BEGIN
    DELETE FROM prompt_dialogue WHERE input_id=OLD.id OR previous_id=OLD.id;
    DELETE FROM prompt_dialogue WHERE reply=OLD.id
      AND (NEW.parent_id IS NOT OLD.parent_id OR NEW.edited_at IS NOT OLD.edited_at);
  END;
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
  // A filter can remove messages in the middle. Count visible ancestors before the
  // recorded first ID. Receipts predating coverage only recorded a contiguous length.
  const first = typeof row.first === 'number' ? row.first : undefined
  const total = db
    .prepare(`${segments} SELECT count(*) AS n FROM selected s CROSS JOIN messages m
    WHERE m.chat_id=$chat AND m.id BETWEEN s.first_id AND min(s.last_id,$until) AND m.excluded=0`)
    .get({ ...args, until: (first ?? Number(row.message_id)) - 1 })
  return {
    lastGenerationType: String(row.trigger),
    firstIncludedMessageId: Math.max(0, Number(total?.n) - (first === undefined ? Number(row.included) : 0)),
  }
}

export function saveReports(db: DatabaseSync, chat: number, id: number, reports: PromptReport[] | undefined) {
  if (!reports?.length) return
  const insert = db.prepare(`INSERT INTO prompt_receipts(message_id,chat_id,request,included,trigger,report)
    SELECT ?,?,coalesce(max(request),0)+1,?,?,? FROM prompt_receipts WHERE message_id=?`)
  for (const report of reports)
    insert.run(id, chat, report.includedMessages, report.trigger, JSON.stringify(report), id)
}

// Require a visible anchor even when looking up an earlier request. Branch siblings are never candidates.
export function readReports(db: DatabaseSync, chat: ChatCursor, id: number, previous = false) {
  return db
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
    .map((row) => JSON.parse(String(row.report)) as PromptReport)
}
