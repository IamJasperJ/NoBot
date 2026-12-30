import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { GeneratedRound } from '../../shared/generated-images.ts'
import { DomainError } from '../i18n/index.ts'
import { ensureEntryId } from '../lore/book-identity.ts'
import { remapActivation } from '../lore/copy.ts'
import { copyDialogue } from '../prompt/dialogue-view.ts'
import { builtins, defaultPreset } from '../prompt/preset.ts'
import { transaction } from '../storage/database.ts'
import { DEFAULT_WORLD_ID } from '../worlds/world.ts'
import { selectChat, selectWorld } from './selection.ts'
import type { ChatCursor } from './store.ts'
import { versionFor } from './versions.ts'

type RosterItem = { id: string; card: string; role: string | null; patch: string; position: number; muted: number }
type Picture = {
  anchor: number | null
  attached: number
  plugin: string
  action: string
  time: number
  rounds: string
  selected: number
}
type State = {
  prompts?: string | null
  injections?: string | null
  cast: RosterItem[]
  retired: string[]
  grouped: number
  group: string | null
  generation: string | null
  variables: [number | null, string | null, string, string | null, number, number][]
  documents: [number, number, string][]
  marks: [number, string, number][]
  summaries: [number, string | null, number][]
  illustrations: [number, string, number][]
  pictures: Picture[]
  books: string[]
  patches: [string, string, string, string, number][]
  lore: [string, string, number][]
  events: [number, number, string][]
  preset: string | null
  regex: string | null
  paused: number
  presetRegex: [string, string, string][]
  cardRegex: [string, string, string][]
}

// 保留历史署名，已删除或离开世界的角色不会重新获得成员身份和私有变量。
function copyParticipants(db: DatabaseSync, world: number, chat: number, state: State) {
  const people = new Map<string, string>()
  const cards = new Set<string>()
  const present = db.prepare(`SELECT 1 FROM characters WHERE id=? AND (?=? OR EXISTS(
    SELECT 1 FROM world_characters WHERE world_id=? AND character_id=characters.id))`)
  const insert = db.prepare(
    'INSERT INTO chat_participants(id,chat_id,character_id,controller,overrides,position,muted) VALUES(?,?,?,?,?,?,?)',
  )
  const retire = db.prepare('INSERT INTO retired_speakers(chat_id,id) VALUES(?,?)')
  for (const member of state.cast) {
    if (!present.get(member.card, world, DEFAULT_WORLD_ID, world)) {
      retire.run(chat, member.id)
      continue
    }
    const id = randomUUID()
    people.set(member.id, id)
    cards.add(member.card)
    insert.run(id, chat, member.card, member.role, member.patch, member.position, member.muted)
  }
  for (const id of state.retired) retire.run(chat, id)
  if (state.grouped) db.prepare('INSERT INTO group_chats VALUES(?)').run(chat)
  if (state.generation) db.prepare('INSERT INTO chat_group_settings VALUES(?,?)').run(chat, state.generation)
  if (state.group)
    db.prepare(`INSERT INTO group_sessions(chat_id,world_id,group_id)
    SELECT ?,world_id,id FROM group_profiles WHERE world_id=? AND id=?`).run(chat, world, state.group)
  return { people, cards }
}

// 按原 ID 升序插入，所有分支的父节点都先于子节点。只把 ID 映射读入 JS。
function copyTree(
  db: DatabaseSync,
  source: number,
  cutoff: number,
  version: number,
  chat: number,
  people: Map<string, string>,
) {
  db.exec(
    'CREATE TEMP TABLE IF NOT EXISTS restore_ids(dest INTEGER PRIMARY KEY, source INTEGER UNIQUE, archived INTEGER); DELETE FROM restore_ids',
  )
  const base = Number(db.prepare("SELECT seq FROM sqlite_sequence WHERE name='messages'").get()?.seq ?? 0)
  db.prepare(`INSERT INTO restore_ids(dest,source,archived)
    SELECT $base+row_number() OVER (ORDER BY id),id,min(version) FROM (
      SELECT id,null AS version FROM messages WHERE chat_id=$source AND id<=$cutoff
      UNION ALL SELECT id,version FROM version_messages WHERE chat_id=$source AND version>=$version AND id<=$cutoff
    ) GROUP BY id ORDER BY id`).run({ base, source, version, cutoff })
  const merged = `WITH nodes AS (
    SELECT r.dest,m.parent_id,m.role,m.kind,m.speaker_id,m.speaker_name,m.content,m.starred,m.excluded,m.created_at,m.edited_at
    FROM restore_ids r CROSS JOIN messages m ON m.id=r.source WHERE r.archived IS NULL
    UNION ALL
    SELECT r.dest,a.parent_id,a.role,a.kind,a.speaker_id,a.speaker_name,a.content,a.starred,a.excluded,a.created_at,a.edited_at
    FROM restore_ids r CROSS JOIN version_messages a ON a.version=r.archived AND a.id=r.source AND a.chat_id=$source
  )`
  db.prepare(`${merged} INSERT INTO messages(id,chat_id,parent_id,role,kind,speaker_id,speaker_name,content,starred,excluded,created_at,edited_at)
    SELECT n.dest,$chat,p.dest,n.role,n.kind,coalesce(s.value,n.speaker_id),n.speaker_name,n.content,n.starred,
      n.excluded,n.created_at,n.edited_at FROM nodes n LEFT JOIN restore_ids p ON p.source=n.parent_id
      LEFT JOIN json_each($members) s ON s.key=n.speaker_id ORDER BY n.dest`).run({
    source,
    chat,
    members: JSON.stringify(Object.fromEntries(people)),
  })
  const archived =
    'FROM restore_ids r CROSS JOIN version_messages a ON a.chat_id=$source AND a.id=r.source AND a.version=r.archived'
  for (const [table, fields, has] of [
    ['reply_steps', 'transcript,info', 'transcript'],
    ['message_sources', 'original', 'original'],
    ['message_greetings', 'source,ensemble', 'greeting'],
  ] as const) {
    const current = fields
      .split(',')
      .map((f) => `x.${f}`)
      .join(',')
    const previous = fields
      .split(',')
      .map((f) => (f === 'source' ? 'a.greeting' : `a.${f}`))
      .join(',')
    db.prepare(`INSERT INTO ${table}(message_id,${fields})
      SELECT r.dest,${current} FROM restore_ids r CROSS JOIN ${table} x ON x.message_id=r.source WHERE r.archived IS NULL
      UNION ALL SELECT r.dest,${previous} ${archived} WHERE a.${has} IS NOT NULL`).run({ source })
  }
  db.prepare(`INSERT INTO command_inputs(message_id) SELECT r.dest FROM restore_ids r
    JOIN command_inputs ci ON ci.message_id=r.source WHERE r.archived IS NULL
    UNION ALL SELECT r.dest ${archived} WHERE a.command_input`).run({ source })
  db.prepare(`INSERT INTO message_images(message_id,position,image_id)
    SELECT r.dest,i.position,i.image_id FROM restore_ids r CROSS JOIN message_images i ON i.message_id=r.source WHERE r.archived IS NULL
    UNION ALL SELECT r.dest,i.key,i.value ${archived} CROSS JOIN json_each(a.images) i`).run({ source })
  db.prepare(`INSERT INTO message_metadata(message_id,data)
    SELECT r.dest,CASE WHEN a.version IS NULL THEN x.data ELSE a.data END
    FROM restore_ids r LEFT JOIN message_metadata x ON x.message_id=r.source
    LEFT JOIN version_metadata a ON a.message_id=r.source AND a.version=(
      SELECT min(version) FROM version_metadata WHERE message_id=r.source AND version>=?)
    WHERE a.data IS NOT NULL OR (a.version IS NULL AND x.data IS NOT NULL)`).run(version)
  copyDialogue(db, chat, { version })
  const ids = new Map(
    db
      .prepare('SELECT source,dest FROM restore_ids')
      .all()
      .map((r) => [Number(r.source), Number(r.dest)]),
  )
  db.exec('DELETE FROM restore_ids')
  return (id: number) => {
    const dest = ids.get(id)
    if (!dest) throw new DomainError('HISTORY_WRITE_FAILED')
    return dest
  }
}

function restoreState(
  db: DatabaseSync,
  world: number,
  chat: number,
  state: State,
  remap: (id: number) => number,
  { people, cards }: ReturnType<typeof copyParticipants>,
) {
  if (state.prompts)
    db.prepare(
      "INSERT INTO chat_prompt_sets SELECT ?,?, EXISTS(SELECT 1 FROM json_each(?) WHERE json_extract(value,'$.once'))",
    ).run(chat, state.prompts, state.prompts)
  if (state.injections) db.prepare('INSERT INTO chat_injections VALUES(?,?)').run(chat, state.injections)
  const variable = db.prepare('INSERT INTO variable_changes VALUES(?,?,?,?,?,?)')
  const structured = db.prepare('INSERT INTO variable_json VALUES(?,?,?,?)')
  for (const [at, actor, name, value, generated, json] of state.variables) {
    if (actor && !cards.has(actor)) continue
    const anchor = at === null ? null : remap(at)
    variable.run(chat, anchor, actor, name, value, generated)
    if (json) structured.run(chat, anchor ?? 0, actor ?? '', name)
  }
  const doc = db.prepare("INSERT INTO variable_documents VALUES('message',?,?,?,?,?)")
  for (const [at, v, data] of state.documents) doc.run(String(remap(at)), world, remap(at), v, data)
  const mark = db.prepare('INSERT INTO checkpoints VALUES(?,?,?,?,?)')
  for (const [at, name, time] of state.marks) mark.run(randomUUID(), chat, remap(at), name, time)
  const summary = db.prepare('INSERT INTO story_summaries VALUES(?,?,?,?)')
  for (const [at, text, time] of state.summaries) summary.run(chat, remap(at), text, time)
  const illustration = db.prepare('INSERT INTO message_illustrations VALUES(?,?,?)')
  for (const [at, image, active] of state.illustrations) illustration.run(remap(at), image, active)
  const picture = db.prepare('INSERT INTO generated_images VALUES(?,?,?,?,?,?,?,?,?)')
  for (const p of state.pictures) {
    const at = p.anchor === null ? null : remap(p.anchor)
    const rounds = JSON.parse(p.rounds) as GeneratedRound[]
    for (const { options } of rounds) if (options.actor) options.actor = people.get(options.actor) ?? options.actor
    picture.run(
      randomUUID(),
      chat,
      at,
      p.attached ? at : null,
      p.plugin,
      p.action,
      p.time,
      JSON.stringify(rounds),
      p.selected,
    )
  }
  const bind = db.prepare('INSERT INTO lorebook_links SELECT world_id,?,id FROM lorebooks WHERE world_id=? AND id=?')
  const linked = new Set(state.books.filter((id) => bind.run(chat, world, id).changes))
  const override = db.prepare('INSERT INTO lorebook_overrides VALUES(?,?,?,?,?,?,?)')
  for (const [book, entry, kind, patch, time] of state.patches) {
    if (!linked.has(book)) continue
    if (kind === 'add') ensureEntryId(db, book, entry)
    override.run(world, chat, book, entry, kind, patch, time)
  }
  const lore = db.prepare('INSERT INTO lore VALUES(?,?,?,?,?)')
  const entryIds = new Map<string, string>()
  for (const [old, entry, time] of state.lore) {
    const id = randomUUID()
    entryIds.set(old, id)
    lore.run(id, world, chat, entry, time)
  }
  const event = db.prepare('INSERT INTO lore_activations VALUES(?,?,?)')
  for (const [at, turn, entries] of state.events) event.run(remap(at), turn, remapActivation(entries, entryIds))
  const preset = db.prepare('INSERT INTO preset_regex SELECT ?,id,?,? FROM prompt_presets WHERE id=?')
  for (const [id, key, enabled] of state.presetRegex) preset.run(chat, key, enabled, id)
  const card = db.prepare('INSERT INTO card_regex VALUES(?,?,?,?)')
  for (const [id, key, enabled] of state.cardRegex) if (cards.has(id)) card.run(chat, id, key, enabled)
  if (state.regex) db.prepare('INSERT INTO regex_rules VALUES(?,1,?)').run(chat, state.regex)
  if (state.paused) db.prepare('INSERT INTO regex_paused VALUES(?)').run(chat)
}

export interface RestoreRequest {
  world: number
  version: number
  title: string
}
export function restoreVersion(db: DatabaseSync, { world, version, title }: RestoreRequest): ChatCursor {
  return transaction(db, () => {
    const original = versionFor(db, world, version)
    const state = JSON.parse(
      String(db.prepare('SELECT state FROM chat_versions WHERE id=?').get(version)!.state),
    ) as State
    // 已删除的显式预设不能导致副本自动启用另一个预设所携带的脚本。
    const preset =
      state.preset &&
      !builtins.has(state.preset) &&
      !db.prepare('SELECT 1 FROM prompt_presets WHERE id=?').get(state.preset)
        ? defaultPreset(world)
        : state.preset
    const result = db
      .prepare(`INSERT INTO chats(world_id,title,custom_title,scene,sync_world_time,mode,self_replies,
      model,prompt_preset,author_note,quick_replies,revision,updated_at)
      SELECT world_id,?,1,state->>'scene',state->>'sync',state->>'mode',state->>'self',state->>'model',
      ?,state->>'note',state->>'quick',1,?
      FROM chat_versions v WHERE id=?`)
      .run(title, preset, Date.now(), version)
    const id = Number(result.lastInsertRowid)
    const cast = copyParticipants(db, world, id, state)
    const remap = copyTree(db, original.chat, original.cutoff, version, id, cast.people)
    restoreState(db, world, id, state, remap, cast)
    const leaf = remap(original.leaf)
    const row = db.prepare('UPDATE chats SET active_leaf_id=? WHERE id=? RETURNING sync_world_time').get(leaf, id)
    selectWorld(db, world)
    selectChat(db, world, id)
    return { id, worldId: world, leaf, revision: 1, syncWorldTime: Boolean(row?.sync_world_time) }
  })
}
