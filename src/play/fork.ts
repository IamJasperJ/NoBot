import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { GeneratedRound } from '../../shared/generated-images.ts'
import { requireAlternative } from '../chats/alternatives.ts'
import { segments } from '../chats/branch-path.ts'
import { selectChat, selectWorld } from '../chats/selection.ts'
import type { ChatCursor } from '../chats/store.ts'
import { Conflict, DomainError } from '../i18n/index.ts'
import { remapActivation } from '../lore/copy.ts'
import { copyDialogue } from '../prompt/dialogue-view.ts'
import { transaction } from '../storage/database.ts'
import { worldRules } from '../worlds/world.ts'

export interface ForkRequest {
  chat: ChatCursor
  messageId: number
  anchor?: number
  title: string
}

// Participant IDs are local to a chat. Preserve inactive speakers as well as the active roster.
function copyRoster(db: DatabaseSync, from: number, to: number) {
  const insert = db.prepare(`INSERT INTO chat_participants(id,chat_id,character_id,controller,overrides,position,muted)
    SELECT ?,?,character_id,controller,overrides,position,muted FROM chat_participants WHERE chat_id=? AND id=?`)
  const participants = new Map<string, string>()
  for (const { id } of db.prepare('SELECT id FROM chat_participants WHERE chat_id=? ORDER BY rowid').all(from)) {
    const copied = randomUUID()
    participants.set(String(id), copied)
    insert.run(copied, to, from, String(id))
  }
  db.prepare('INSERT INTO group_chats(chat_id) SELECT ? FROM group_chats WHERE chat_id=?').run(to, from)
  db.prepare('INSERT INTO chat_group_settings SELECT ?,generation FROM chat_group_settings WHERE chat_id=?').run(
    to,
    from,
  )
  db.prepare(`INSERT INTO group_sessions(chat_id,world_id,group_id)
    SELECT ?,world_id,group_id FROM group_sessions WHERE chat_id=?`).run(to, from)
  // Preserve only the chat-local byline ID for former speakers. Never recreate deleted characters.
  db.prepare('INSERT INTO retired_speakers(chat_id,id) SELECT ?,id FROM retired_speakers WHERE chat_id=?').run(to, from)
  return participants
}

// A copied lore entry receives a new ID. Rebind its activation history without touching embedded card keys.
function copyLore(db: DatabaseSync, chat: ChatCursor, to: number, base: number) {
  // Stable entry IDs preserve activation history while the new chat owns its overrides.
  db.prepare(`INSERT INTO lorebook_links(world_id,chat_id,book_id)
    SELECT world_id,?,book_id FROM lorebook_links WHERE chat_id=? ORDER BY rowid`).run(to, chat.id)
  db.prepare(`INSERT INTO lorebook_overrides(world_id,chat_id,book_id,entry_id,kind,patch,updated_at)
    SELECT world_id,?,book_id,entry_id,kind,patch,updated_at FROM lorebook_overrides WHERE chat_id=? ORDER BY rowid`).run(
    to,
    chat.id,
  )
  const entries = db.prepare('SELECT id,definition,updated_at FROM lore WHERE world_id=? AND chat_id=? ORDER BY rowid')
  const insert = db.prepare('INSERT INTO lore(id,world_id,chat_id,definition,updated_at) VALUES(?,?,?,?,?)')
  const remap = new Map<string, string>()
  for (const entry of entries.all(chat.worldId, chat.id)) {
    const id = randomUUID()
    remap.set(String(entry.id), id)
    insert.run(id, chat.worldId, to, String(entry.definition), Number(entry.updated_at))
  }
  const read = db.prepare(`SELECT m.ordinal,a.turn,a.entries FROM temp.fork_path m
    CROSS JOIN lore_activations a ON a.message_id=m.source ORDER BY m.ordinal`)
  const record = db.prepare('INSERT INTO lore_activations(message_id,turn,entries) VALUES(?,?,?)')
  for (const row of read.iterate()) {
    record.run(base + Number(row.ordinal), Number(row.turn), remapActivation(String(row.entries), remap))
  }
}

function copyStory(db: DatabaseSync, chat: ChatCursor, to: number, target: number, participants: Map<string, string>) {
  // Materialize only IDs, never message bodies. Parent IDs are lower than their children, even across swipes.
  db.exec('CREATE TEMP TABLE fork_path(ordinal INTEGER PRIMARY KEY, source INTEGER NOT NULL UNIQUE)')
  const path = db.prepare(`${segments} INSERT INTO temp.fork_path(source)
    SELECT m.id FROM selected s CROSS JOIN messages m
    WHERE m.chat_id=$chat AND m.id BETWEEN s.first_id AND s.last_id ORDER BY m.id`)
  const count = Number(path.run({ chat: chat.id, world: chat.worldId, leaf: target }).changes)
  if (!count) throw new DomainError('MESSAGE_OFF_PATH')
  // BEGIN IMMEDIATE reserves the writer. The next contiguous ID range is private to this transaction.
  const base = Number(db.prepare("SELECT seq FROM sqlite_sequence WHERE name='messages'").get()?.seq ?? 0)
  db.prepare(`INSERT INTO messages(id,chat_id,parent_id,role,kind,speaker_id,speaker_name,content,starred,excluded,created_at,edited_at)
    SELECT $base+f.ordinal,$dest,CASE WHEN f.ordinal>1 THEN $base+f.ordinal-1 END,
      m.role,m.kind,coalesce(p.id,m.speaker_id),m.speaker_name,m.content,m.starred,m.excluded,m.created_at,m.edited_at
    FROM temp.fork_path f CROSS JOIN messages m ON m.id=f.source
    LEFT JOIN chat_participants old ON old.chat_id=m.chat_id AND old.id=m.speaker_id
    LEFT JOIN chat_participants p ON p.chat_id=$dest AND p.character_id=old.character_id
    ORDER BY f.ordinal`).run({ base, dest: to })
  db.prepare(`INSERT INTO command_inputs(message_id)
    SELECT ?+f.ordinal FROM temp.fork_path f CROSS JOIN command_inputs ci ON ci.message_id=f.source`).run(base)
  db.prepare('INSERT INTO chat_prompt_sets SELECT ?,entries,ephemeral FROM chat_prompt_sets WHERE chat_id=?').run(
    to,
    chat.id,
  )
  db.prepare('INSERT INTO chat_injections SELECT ?,data FROM chat_injections WHERE chat_id=?').run(to, chat.id)
  db.prepare(
    `INSERT INTO message_metadata SELECT ?+f.ordinal,x.data FROM temp.fork_path f CROSS JOIN message_metadata x ON x.message_id=f.source`,
  ).run(base)
  db.prepare(`INSERT INTO message_sources(message_id,original)
    SELECT ?+f.ordinal,s.original FROM temp.fork_path f CROSS JOIN message_sources s ON s.message_id=f.source`).run(
    base,
  )
  db.prepare(`INSERT INTO message_greetings(message_id,source,ensemble)
    SELECT ?+f.ordinal,g.source,g.ensemble FROM temp.fork_path f CROSS JOIN message_greetings g ON g.message_id=f.source`).run(
    base,
  )
  db.prepare(`INSERT INTO message_images(message_id,position,image_id)
    SELECT ?+f.ordinal,i.position,i.image_id FROM temp.fork_path f
    CROSS JOIN message_images i ON i.message_id=f.source`).run(base)
  db.prepare(`INSERT INTO message_illustrations(message_id,image_id,active)
    SELECT ?+f.ordinal,i.image_id,i.active FROM temp.fork_path f
    CROSS JOIN message_illustrations i ON i.message_id=f.source ORDER BY f.ordinal,i.rowid`).run(base)
  db.prepare(`INSERT INTO message_clips(message_id,clip_id,position,active)
    SELECT ?+f.ordinal,i.clip_id,i.position,i.active FROM temp.fork_path f
    CROSS JOIN message_clips i ON i.message_id=f.source`).run(base)
  db.prepare(`INSERT INTO reply_steps(message_id,transcript,info)
    SELECT ?+f.ordinal,s.transcript,s.info FROM temp.fork_path f CROSS JOIN reply_steps s ON s.message_id=f.source`).run(
    base,
  )
  copyDialogue(db, to, { base })
  db.prepare(`INSERT INTO story_summaries(chat_id,message_id,text,updated_at)
    SELECT ?,?+f.ordinal,s.text,s.updated_at FROM story_summaries s JOIN temp.fork_path f ON f.source=s.message_id
    WHERE s.chat_id=?`).run(to, base, chat.id)
  db.prepare(`INSERT INTO summary_reviews(message_id)
    SELECT ?+f.ordinal FROM temp.fork_path f CROSS JOIN summary_reviews r ON r.message_id=f.source`).run(base)
  const checkpoints = db
    .prepare(`SELECT f.ordinal,c.name,c.updated_at FROM checkpoints c
    JOIN temp.fork_path f ON f.source=c.message_id WHERE c.chat_id=?`)
    .all(chat.id)
  const copy = db.prepare('INSERT INTO checkpoints(id,chat_id,message_id,name,updated_at) VALUES(?,?,?,?,?)')
  for (const c of checkpoints)
    copy.run(randomUUID(), to, base + Number(c.ordinal), String(c.name), Number(c.updated_at))
  // Copy values on the selected path with the same character IDs. The new chat controls its own write permissions.
  db.prepare(`INSERT INTO variable_changes(chat_id,message_id,character_id,name,value,generated)
    SELECT ?,?+f.ordinal,v.character_id,v.name,v.value,v.generated FROM variable_changes v
    LEFT JOIN temp.fork_path f ON f.source=v.message_id
    WHERE v.chat_id=? AND (v.message_id IS NULL OR f.ordinal IS NOT NULL)`).run(to, base, chat.id)
  db.prepare(`INSERT INTO variable_json(chat_id,anchor,actor,name)
    SELECT ?,coalesce(?+f.ordinal,0),v.actor,v.name FROM variable_json v
    LEFT JOIN temp.fork_path f ON f.source=v.anchor
    WHERE v.chat_id=? AND (v.anchor=0 OR f.ordinal IS NOT NULL)`).run(to, base, chat.id)
  db.prepare(`INSERT INTO variable_documents(scope,owner,world_id,message_id,version,data)
    SELECT 'message',CAST(CAST(? AS INTEGER)+f.ordinal AS TEXT),v.world_id,?+f.ordinal,v.version,v.data FROM temp.fork_path f
    CROSS JOIN variable_documents v ON v.message_id=f.source WHERE v.scope='message'`).run(base, base)
  // Standalone images before the opening message have no anchor. Other images follow only messages copied to the new chat; redraws use the new chat's character IDs.
  const images = db.prepare(`SELECT g.id,g.rounds,f.ordinal FROM generated_images g
    LEFT JOIN temp.fork_path f ON f.source=g.anchor_id
    WHERE g.chat_id=? AND (g.anchor_id IS NULL OR f.ordinal IS NOT NULL) ORDER BY g.rowid`)
  const insertImage = db.prepare(`INSERT INTO generated_images
    (id,chat_id,anchor_id,message_id,plugin_id,action_id,created_at,rounds,selected)
    SELECT $id,$chat,$anchor,CASE WHEN message_id IS NOT NULL THEN $anchor END,plugin_id,action_id,created_at,$rounds,selected
    FROM generated_images WHERE id=$source`)
  for (const row of images.iterate(chat.id)) {
    const rounds = JSON.parse(String(row.rounds)) as GeneratedRound[]
    for (const { options } of rounds) {
      // Departed characters retain their historical IDs so clearing them does not route redraw requests to another character.
      if (options.actor && participants.has(options.actor)) options.actor = participants.get(options.actor)
    }
    insertImage.run({
      id: randomUUID(),
      chat: to,
      anchor: row.ordinal === null ? null : base + Number(row.ordinal),
      rounds: JSON.stringify(rounds),
      source: String(row.id),
    })
  }
  copyLore(db, chat, to, base)
  db.exec('DROP TABLE temp.fork_path')
  return base + count
}

export function forkChat(db: DatabaseSync, { chat, messageId, anchor, title }: ForkRequest): ChatCursor {
  if (!worldRules(chat.worldId).allowBranches) throw new DomainError('BRANCHING_DISABLED')
  return transaction(db, () => {
    const current = db
      .prepare('SELECT revision,active_leaf_id FROM chats WHERE id=? AND world_id=?')
      .get(chat.id, chat.worldId)
    if (!current) throw new DomainError('CHAT_NOT_FOUND')
    if (current.revision !== chat.revision || current.active_leaf_id !== chat.leaf) throw new Conflict('STALE_CHAT')
    if (anchor !== undefined) requireAlternative(db, chat, anchor, messageId)
    else {
      const onPath = db.prepare(`${segments} SELECT 1 FROM messages WHERE chat_id=$chat AND id=$target
        AND EXISTS(SELECT 1 FROM selected WHERE $target BETWEEN first_id AND last_id)`)
      if (!onPath.get({ world: chat.worldId, chat: chat.id, leaf: chat.leaf, target: messageId }))
        throw new DomainError('MESSAGE_OFF_PATH')
    }
    const row = db
      .prepare(`INSERT INTO chats
      (world_id,title,custom_title,scene,sync_world_time,mode,self_replies,model,prompt_preset,author_note,quick_replies,revision,updated_at)
      SELECT world_id,?,1,scene,sync_world_time,mode,self_replies,model,prompt_preset,author_note,quick_replies,1,?
      FROM chats WHERE id=? AND world_id=?`)
      .run(title, Date.now(), chat.id, chat.worldId)
    const id = Number(row.lastInsertRowid)
    const participants = copyRoster(db, chat.id, id)
    // A fork starts with independent copies of the original rules and grants.
    db.prepare(
      'INSERT INTO regex_rules(chat_id,revision,rules) SELECT ?,revision,rules FROM regex_rules WHERE chat_id=?',
    ).run(id, chat.id)
    db.prepare(`INSERT INTO card_regex(chat_id,character_id,fingerprint,enabled)
      SELECT ?,character_id,fingerprint,enabled FROM card_regex WHERE chat_id=?`).run(id, chat.id)
    db.prepare('INSERT INTO regex_paused SELECT ? FROM regex_paused WHERE chat_id=?').run(id, chat.id)
    db.prepare(`INSERT INTO preset_regex(chat_id,preset_id,fingerprint,enabled)
      SELECT ?,preset_id,fingerprint,enabled FROM preset_regex WHERE chat_id=?`).run(id, chat.id)
    const leaf = copyStory(db, chat, id, messageId, participants)
    db.prepare('UPDATE chats SET active_leaf_id=? WHERE id=?').run(leaf, id)
    selectWorld(db, chat.worldId)
    selectChat(db, chat.worldId, id)
    return { id, worldId: chat.worldId, syncWorldTime: false, leaf, revision: 1 }
  })
}
