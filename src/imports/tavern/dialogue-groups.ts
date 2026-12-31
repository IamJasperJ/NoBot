import { z } from 'zod'
import { inlineImage } from '../../characters/media.ts'
import type { ReplyMode } from '../../chats/group.ts'
import { type Fields, fields } from '../../chats/metadata.ts'
import { DomainError } from '../../i18n/index.ts'
import { catalogName } from './catalog-links.ts'
import type { TavernContext } from './context.ts'

const sourceId = z.union([z.string().min(1).max(255), z.number().int()]).transform(String)
const filename = z.string().max(255)
const profile = z.object({
  id: sourceId.optional(),
  chat_id: sourceId.optional(),
  chats: z.array(sourceId).optional(),
  chat_metadata: fields.nullish(),
  past_metadata: z.record(z.string(), fields.nullish()).nullish(),
  name: z.string().trim().max(120).optional(),
  members: z.array(filename).max(12),
  disabled_members: z.array(filename).optional(),
  activation_strategy: z.coerce.number().int().min(0).max(3).default(0),
  generation_mode: z.coerce.number().int().min(0).max(2).default(0),
  generation_mode_join_prefix: z.string().max(2048).optional(),
  generation_mode_join_suffix: z.string().max(2048).optional(),
  allow_self_responses: z.boolean().optional(),
  auto_mode_delay: z.coerce.number().int().min(1).max(999).optional(),
  fav: z.union([z.boolean(), z.literal('true'), z.literal('false')]).optional(),
  avatar_url: z.string().nullish(),
})

const modes: ReplyMode[] = ['natural', 'all', 'manual', 'pooled']
const cards = ['swap', 'join', 'joinMuted'] as const

// A chat file ID is scoped by its owning group, not by the visible group name.
// Never guess the owner of an ambiguous reference.
export function importGroups(ctx: TavernContext) {
  const owners = new Map<string, { id?: string; metadata?: Fields } | null>()
  const names = new Set(
    ctx.db
      .prepare('SELECT name FROM group_profiles WHERE world_id=?')
      .all(ctx.worldId)
      .map((row) => String(row.name)),
  )
  for (const path of ctx.files.keys()) {
    const file = /^groups\/([^/]+)\.json$/i.exec(path)?.[1]
    if (!file) continue
    ctx.attempt('groups', path, () => {
      const { chats, chat_id, chat_metadata, past_metadata, ...data } = profile.parse(ctx.json(path))
      const source = data.id ?? file
      const current = chat_id ?? source
      const original = data.name || file
      const name = catalogName(ctx, names, original)
      const warnings: string[] = []
      const id = ctx.add(
        'groups',
        path,
        original,
        () => {
          const muted: string[] = []
          const actors = data.members.map((member) => {
            const actor = ctx.characters.get(member.normalize('NFC'))
            if (!actor) throw new DomainError('GROUP_ACTOR_UNAVAILABLE')
            if (data.disabled_members?.includes(member)) muted.push(actor.id)
            return actor.id
          })
          const connected = ctx.groupPersonas.get(source) ?? []
          const candidates = [...new Set(connected.flatMap((avatar) => ctx.personas.get(avatar)?.id ?? []))]
          if (candidates.length !== connected.length)
            warnings.push(ctx.t('部分群聊人设未关联。', 'Some group personas could not be linked.'))
          if (data.avatar_url && !data.avatar_url.startsWith('data:') && !data.avatar_url.startsWith('/img/'))
            warnings.push(ctx.t('群聊外部头像未下载。', 'The remote group avatar was not downloaded.'))
          const saved = ctx.store.groups.save(ctx.worldId, {
            name,
            actors,
            muted,
            avatar: data.avatar_url?.startsWith('data:') ? ctx.store.images.add(inlineImage(data.avatar_url)) : null,
            player: candidates.length === 1 ? candidates[0] : undefined,
            candidates: candidates.length > 1 ? candidates : [],
            favorite: data.fav === true || data.fav === 'true',
            mode: modes[data.activation_strategy],
            allowSelfReplies: data.allow_self_responses,
            generation: {
              cards: cards[data.generation_mode],
              prefix: data.generation_mode_join_prefix,
              suffix: data.generation_mode_join_suffix,
              autoDelay: data.auto_mode_delay,
            },
          }).id
          names.add(name)
          return saved
        },
        // Opening or adding chats changes the ST group file but not the group profile.
        { warnings, copyName: name, conflict: names.has(name), fingerprint: JSON.stringify(data) },
      )
      for (const key of new Set([...(chats ?? []), current])) {
        const file = key.normalize('NFC')
        const metadata = key === current ? chat_metadata : past_metadata?.[key]
        owners.set(file, owners.has(file) ? null : { id, metadata: metadata ?? undefined })
      }
    })
  }
  return owners
}

// Older ST versions stored group chat headers in the profile. A JSONL header
// takes priority, just as it does when ST upgrades a group chat on startup.
export function groupHistory(text: string, metadata?: Fields) {
  if (!metadata) return text
  const first = JSON.parse(text.trimStart().split('\n', 1)[0]!)
  return first && Object.hasOwn(first, 'chat_metadata')
    ? text
    : `${JSON.stringify({ chat_metadata: metadata })}\n${text}`
}
