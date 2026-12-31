import { z } from 'zod'
import type { GroupProfiles } from '../../chats/group-profiles.ts'
import { DomainError } from '../../i18n/index.ts'
import { bookView } from '../../lore/book-view.ts'
import { readChatFile } from '../../play/exchange.ts'
import { noteSchema } from '../../prompt/preset.ts'
import type { TavernContext } from './context.ts'
import { groupHistory, importGroups } from './dialogue-groups.ts'
import { attachmentReader } from './dialogue-media.ts'

const metadata = z.object({
  persona: z.string().nullish(),
  world_info: z.string().nullish(),
  scenario: z.string().max(40000).nullish(),
  mes_example: z.string().max(40000).nullish(),
  note_prompt: z.string().nullish(),
  note_interval: z.coerce.number().nullish(),
  note_depth: z.coerce.number().nullish(),
  note_role: z.coerce.number().int().min(0).max(2).nullish(),
  note_position: z.coerce.number().nullish(),
})
const header = z.object({ chat_metadata: metadata.nullish() })
type Group = ReturnType<GroupProfiles['get']>

function migrateChat(
  ctx: TavernContext,
  source: string,
  title: string,
  warnings: string[],
  group?: Group,
  actor?: string,
) {
  const { store, worldId } = ctx
  const actors = group?.actors ?? (actor ? [actor] : [])
  if (!actors.length)
    warnings.push(
      ctx.t('没有对应的角色或群组，保留消息署名。', 'No matching character or group. Speaker names retained.'),
    )
  if (source.length > 10_000_000) throw new DomainError('CHAT_IMPORT_TOO_LARGE')
  let meta: z.output<typeof metadata> = {}
  const {
    messages,
    title: original,
    report,
    state,
  } = readChatFile(source, true, {
    header(input) {
      meta = header.parse(input).chat_metadata ?? {}
    },
    character(input) {
      if (actor) return actor
      if (input && typeof input === 'object' && 'original_avatar' in input && typeof input.original_avatar === 'string')
        return ctx.characters.get(input.original_avatar.normalize('NFC'))?.id
    },
    attachments: attachmentReader(ctx, warnings),
  })
  const skipped = report.system + report.ambiguous
  if (skipped)
    warnings.push(`${ctx.t('跳过系统、工具或身份不明记录', 'System, tool or ambiguous rows skipped')} × ${skipped}`)
  if (report.invalidDates) warnings.push(`${ctx.t('无法识别的时间戳', 'Invalid timestamps')} × ${report.invalidDates}`)
  if (report.injections) warnings.push(ctx.t('注入记录已保留，未启用。', 'Prompt injections retained but disabled.'))

  // A chat lock takes precedence over character/group connections and account defaults.
  // Never bind a foreign chat to a pre-existing NoBot persona by name alone.
  const defaultPlayer = ctx.defaultPersona ? ctx.personas.get(ctx.defaultPersona)?.id : undefined
  let player = meta.persona
    ? ctx.personas.get(meta.persona.normalize('NFC'))?.id
    : (group?.player ?? store.personas.resolve(worldId, actors, defaultPlayer ?? null))
  if (meta.persona && !player) warnings.push(ctx.t('未找到锁定的玩家人设。', 'Locked player persona not found.'))
  if (!meta.persona && !player) {
    const last = messages.findLast((message) => message.role === 'user' && message.name)
    if (last) {
      const matching = [...ctx.personas.values()].filter((p) => p.name === last.name)
      if (matching.length === 1) player = matching[0]!.id
    }
  }
  const promptPreset = ctx.defaultPreset ? ctx.presets.get(ctx.defaultPreset) : undefined
  if (ctx.defaultPreset && !promptPreset)
    warnings.push(ctx.t('未找到原预设，沿用世界设置。', 'Source preset not found. Using world settings.'))
  if (meta.note_prompt && meta.note_position != null && meta.note_position !== 1)
    warnings.push(ctx.t('作者注释将按深度插入。', 'The author’s note will use depth-based insertion.'))
  const authorNote = meta.note_prompt
    ? noteSchema.parse({
        text: meta.note_prompt,
        interval: meta.note_interval ?? undefined,
        depth: meta.note_depth ?? undefined,
        role: ['system', 'user', 'assistant'][meta.note_role ?? 0],
      })
    : null
  const chat = store.start(
    worldId,
    { actors, muted: group?.muted ?? [], player: player ?? null },
    {
      title: original ?? title,
      promptPreset: promptPreset ?? null,
      scene: meta.scenario ?? '',
      authorNote,
      ...(group && {
        mode: group.mode,
        allowSelfReplies: group.allowSelfReplies,
        groupGeneration: { ...group.generation, examples: meta.mes_example ?? group.generation.examples },
      }),
    },
    undefined,
    messages,
    { ...state, profile: group?.id, select: false },
  )
  const books = new Set(ctx.globalBooks)
  if (meta.world_info) books.add(meta.world_info)
  let missing = 0
  for (const name of books) {
    const id = ctx.books.get(name.normalize('NFC'))
    if (!id) {
      missing++
      continue
    }
    const { revision } = bookView(ctx.db, worldId, id, chat.id).info
    store.books.link(worldId, id, revision, chat.id, true)
  }
  if (missing) warnings.push(`${ctx.t('未匹配到关联世界书', 'Unmatched linked books')} × ${missing}`)
  return chat.id
}

export function importDialogues(ctx: TavernContext) {
  const owners = importGroups(ctx)
  if (!ctx.has('chats')) return
  const soloActors = new Map<string, string | null>()
  for (const [filename, actor] of ctx.characters) {
    const key = filename.replace(/\.[^.]+$/, '')
    soloActors.set(key, soloActors.has(key) ? null : actor.id)
  }
  for (const path of ctx.files.keys()) {
    const solo = /^chats\/([^/]+)\/([^/]+)\.jsonl$/i.exec(path)
    const collective = /^group chats\/([^/]+)\.jsonl$/i.exec(path)?.[1]
    if (!solo && !collective) continue
    ctx.attempt('chats', path, () => {
      const warnings: string[] = []
      const owner = collective ? owners.get(collective) : undefined
      const group = owner?.id ? ctx.store.groups.get(ctx.worldId, owner.id) : undefined
      const actor = solo ? (soloActors.get(solo[1]!) ?? undefined) : undefined
      const title = (solo?.[2] ?? group?.name ?? collective!).slice(0, 120)
      const file = ctx.text(path)
      const source = groupHistory(file, owner?.metadata)
      ctx.add('chats', path, title, () => migrateChat(ctx, source, title, warnings, group, actor), {
        warnings,
        fingerprint: file === source ? undefined : source,
      })
    })
  }
}
