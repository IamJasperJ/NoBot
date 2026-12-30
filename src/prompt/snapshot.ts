import type { DatabaseSync } from 'node:sqlite'
import type { ChatCursor } from '../chats/store.ts'
import { Conflict } from '../i18n/index.ts'
import { promptLayers } from '../lore/book-view.ts'
import { defaultPreset } from './preset.ts'

// Reuse the same visibility query as the actual book read. No card, preset or book
// body is loaded while checking a turn, including inside the final write transaction.
export function createSnapshotReader(db: DatabaseSync) {
  const changes = db.prepare('SELECT total_changes() AS local, data_version AS remote FROM pragma_data_version')
  const dependencies = db.prepare(`${promptLayers}
    SELECT c.revision, w.updated_at AS world, l.revision AS location, r.revision AS rules,
      (SELECT revision FROM global_regex WHERE id=1) AS global_rules,
      coalesce(c.prompt_preset,w.prompt_preset,$builtin) AS preset,p.revision AS preset_revision,
      (SELECT json_group_array(json_array(a.id,a.updated_at,v.revision) ORDER BY t.id)
        FROM chat_participants t JOIN characters a INDEXED BY character_profile ON t.character_id=a.id
        LEFT JOIN world_characters v ON v.world_id=w.id AND v.character_id=a.id
        WHERE t.chat_id=c.id AND (t.controller IS NOT NULL OR t.character_id IN (SELECT value FROM json_each($actors)))
      ) AS members,
      (SELECT json_group_array(json_array(b.id,b.revision,s.position,s.chat_id,s.world_book,s.actors) ORDER BY b.id)
        FROM layers s JOIN lorebooks b ON b.id=s.book_id AND b.world_id=w.id) AS books,
      (SELECT json_group_array(json_array(id,updated_at) ORDER BY rowid) FROM lore
        WHERE world_id=w.id AND (chat_id IS NULL OR chat_id=c.id)) AS entries,
      (SELECT json_group_array(json_array(scope,owner,version) ORDER BY scope) FROM variable_documents
        WHERE (scope,owner) IN (('global','local'),('world',cast(w.id AS TEXT)),
        ('message',cast($leaf AS TEXT)),('preset',w.id||'/'||coalesce(c.prompt_preset,w.prompt_preset,$builtin)))) AS variables
    FROM worlds w LEFT JOIN chats c ON c.id=$chat AND c.world_id=w.id
    LEFT JOIN locations l ON l.chat_id=c.id
    LEFT JOIN regex_rules r ON r.chat_id=c.id
    LEFT JOIN prompt_presets p ON p.id=coalesce(c.prompt_preset,w.prompt_preset)
    WHERE w.id=$world`)
  return (world: number, chat: ChatCursor | undefined, speakers: string[]) => {
    const args = {
      world,
      chat: chat?.id ?? null,
      leaf: chat?.leaf ?? null,
      actors: JSON.stringify(speakers),
      builtin: defaultPreset(world),
    }
    function read() {
      const row = dependencies.get(args)
      if (chat && row?.revision !== chat.revision) throw new Conflict('CHAT_REOPEN_REQUIRED')
      if (!row) throw new Conflict('PROMPT_CONTEXT_CONFLICT')
      return JSON.stringify(row)
    }
    // Database-wide counters are a cheap negative check, never evidence of a conflict.
    let stamp = changes.get()!
    const expected = read()
    return () => {
      const current = changes.get()!
      if (current.local === stamp.local && current.remote === stamp.remote) return
      if (read() !== expected) throw new Conflict('PROMPT_CONTEXT_CONFLICT')
      stamp = current
    }
  }
}
