import { z } from 'zod'
import { DomainError } from '../i18n/index.ts'

// Scalar subqueries can lose SQLite's JSON subtype. Reassert it at the JSON object boundary.
// Columns that hold serialized documents (e.g. prompts and regex) deliberately stay strings.
export const versionStateSql = `json_object(
  'format',1,
  'prompts',(SELECT entries FROM chat_prompt_sets WHERE chat_id=c.id),
  'injections',(SELECT data FROM chat_injections WHERE chat_id=c.id),
  'scene', c.scene, 'mode', c.mode, 'self',c.self_replies,'sync',c.sync_world_time,
  'note',c.author_note,'quick',c.quick_replies,'model',c.model,'preset',c.prompt_preset,
  'group', (SELECT group_id FROM group_sessions WHERE chat_id=c.id),
  'generation',(SELECT generation FROM chat_group_settings WHERE chat_id=c.id),
  'grouped', EXISTS(SELECT 1 FROM group_chats WHERE chat_id=c.id),
  'cast',json((SELECT json_group_array(json_object('id',id,'card',character_id,'role',controller,
    'patch',overrides,'position',position,'muted',muted) ORDER BY rowid) FROM chat_participants WHERE chat_id=c.id)),
  'retired',json((SELECT json_group_array(id) FROM retired_speakers WHERE chat_id=c.id)),
  'marks',json((SELECT json_group_array(json_array(message_id,name,updated_at)) FROM checkpoints WHERE chat_id=c.id)),
  'summaries',json((SELECT json_group_array(json_array(s.message_id,s.text,s.updated_at,r.message_id IS NOT NULL))
    FROM story_summaries s LEFT JOIN summary_reviews r ON r.message_id=s.message_id WHERE s.chat_id=c.id)),
  'variables',json((SELECT json_group_array(json_array(v.message_id,v.character_id,v.name,v.value,v.generated,j.name IS NOT NULL))
    FROM variable_changes v LEFT JOIN variable_json j ON j.chat_id=v.chat_id AND j.anchor=coalesce(v.message_id,0)
    AND j.actor=coalesce(v.character_id,'') AND j.name=v.name WHERE v.chat_id=c.id)),
  'documents',json((SELECT json_group_array(json_array(d.message_id,d.version,d.data))
    FROM variable_documents d INDEXED BY variable_documents_by_message CROSS JOIN messages m ON m.id=d.message_id
    WHERE d.scope='message' AND m.chat_id=c.id AND d.message_id BETWEEN
      (SELECT min(id) FROM messages WHERE chat_id=c.id) AND (SELECT max(id) FROM messages WHERE chat_id=c.id))),
  'illustrations',json((SELECT json_group_array(json_array(i.message_id,i.image_id,i.active) ORDER BY i.rowid)
    FROM message_illustrations i CROSS JOIN messages m ON m.id=i.message_id WHERE m.chat_id=c.id
    AND i.message_id BETWEEN (SELECT min(id) FROM messages WHERE chat_id=c.id) AND (SELECT max(id) FROM messages WHERE chat_id=c.id))),
  'clips',json((SELECT json_group_array(json_array(i.message_id,i.clip_id,i.position,i.active))
    FROM messages m CROSS JOIN message_clips i ON i.message_id=m.id WHERE m.chat_id=c.id)),
  'pictures',json((SELECT json_group_array(json_object('anchor',anchor_id,'attached',message_id IS NOT NULL,
    'plugin',plugin_id,'action',action_id,'time',created_at,'rounds',rounds,'selected',selected))
    FROM generated_images WHERE chat_id=c.id)),
  'books',json((SELECT json_group_array(book_id ORDER BY rowid) FROM lorebook_links WHERE chat_id=c.id)),
  'patches',json((SELECT json_group_array(json_array(book_id,entry_id,kind,patch,updated_at) ORDER BY rowid)
    FROM lorebook_overrides WHERE chat_id=c.id)),
  'events',json((SELECT json_group_array(json_array(a.message_id,a.turn,a.entries))
    FROM lore_activations a CROSS JOIN messages m ON m.id=a.message_id WHERE m.chat_id=c.id
      AND a.message_id BETWEEN (SELECT min(id) FROM messages WHERE chat_id=c.id) AND (SELECT max(id) FROM messages WHERE chat_id=c.id))),
  'lore',json((SELECT json_group_array(json_array(id,definition,updated_at) ORDER BY rowid)
    FROM lore WHERE world_id=c.world_id AND chat_id=c.id)),
  'presetRegex',json((SELECT json_group_array(json_array(preset_id,fingerprint,enabled)) FROM preset_regex WHERE chat_id=c.id)),
  'cardRegex',json((SELECT json_group_array(json_array(character_id,fingerprint,enabled)) FROM card_regex WHERE chat_id=c.id)),
  'regex',(SELECT rules FROM regex_rules WHERE chat_id=c.id),
  'paused',EXISTS(SELECT 1 FROM regex_paused WHERE chat_id=c.id)
)`

const str = z.string()
const num = z.number().int()
const flag = z.union([z.literal(0), z.literal(1)])
const id = str.min(1)
const rule = z.tuple([id, str, str])
const collections = {
  cast: z.array(
    z.object({ id, card: id, role: z.enum(['human', 'ai']).nullable(), patch: str, position: num, muted: flag }),
  ),
  retired: z.array(id),
  variables: z.array(z.tuple([num.nullable(), id.nullable(), str, str.nullable(), flag, flag])),
  documents: z.array(z.tuple([num, num, str])),
  marks: z.array(z.tuple([num, str, num])),
  // A null summary masks older text on the branch. Earlier versions have no review flag.
  summaries: z.array(z.union([z.tuple([num, str.nullable(), num, flag]), z.tuple([num, str.nullable(), num])])),
  illustrations: z.array(z.tuple([num, id, flag])),
  clips: z.array(z.tuple([num, id, num, flag])).default([]),
  pictures: z.array(
    z.object({ anchor: num.nullable(), attached: flag, plugin: id, action: id, time: num, rounds: str, selected: num }),
  ),
  books: z.array(id),
  patches: z.array(z.tuple([id, id, str, str, num])),
  lore: z.array(z.tuple([id, str, num])),
  events: z.array(z.tuple([num, num, str])),
  presetRegex: z.array(rule),
  cardRegex: z.array(rule),
}
const schema = z.object({
  format: z.literal(1).optional(),
  ...collections,
  grouped: flag,
  group: id.nullable(),
  generation: str.nullable(),
  preset: id.nullable(),
  regex: str.nullable(),
  paused: flag,
  prompts: str.nullish(),
  injections: str.nullish(),
})
export type VersionState = z.output<typeof schema>

export function decodeVersionState(text: string): VersionState {
  try {
    const value = JSON.parse(text)
    // Unversioned snapshots may contain either arrays or their JSON text, even in the same database.
    if (value && typeof value === 'object' && value.format === undefined) {
      for (const key of Object.keys(collections))
        if (typeof value[key] === 'string') value[key] = JSON.parse(value[key])
    }
    const parsed = schema.safeParse(value)
    if (parsed.success) return parsed.data
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
  }
  throw new DomainError('INVALID_VERSION_STATE')
}
