import { hash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { imagePrefix } from '../../../shared/images.ts'
import { filterSources } from '../../../shared/lorebook.ts'
import { personaInjection } from '../../../shared/persona.ts'
import { DomainError } from '../../i18n/index.ts'
import { presetScripts } from '../../prompt/scripts.ts'
import { decodeCard } from '../card-reader.ts'
import { CatalogLinks } from './catalog-links.ts'
import { importGlobalRegex, importPresets, importReplies } from './catalog-tools.ts'
import type { TavernContext } from './context.ts'

const fields = z.record(z.string(), z.unknown())
type Fields = z.infer<typeof fields>
function record(value: unknown): Fields {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Fields) : {}
}
function strings(value: unknown) {
  if (!Array.isArray(value)) return []
  if (value.length > 8192) throw new DomainError('BACKUP_LIMIT')
  return value.filter((v): v is string => typeof v === 'string' && !!v).map((v) => v.normalize('NFC'))
}

const positions = new Map([
  [0, 'prompt'],
  [1, 'prompt'],
  [2, 'noteBefore'],
  [3, 'noteAfter'],
  [4, 'depth'],
  [9, 'none'],
])
const roles = ['system', 'user', 'assistant']
const avatarKey = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[^/\\\p{Cc}]+$/u)
  .transform((s) => s.normalize('NFC'))
const personaName = z.string().trim().min(1).max(120)
const personaConnections = z
  .array(
    z.object({
      type: z.enum(['character', 'group']),
      id: z.union([z.string(), z.number()]).transform((v) => String(v).normalize('NFC')),
    }),
  )
  .max(1000)

function importPersonas(ctx: TavernContext, settings: Fields, names: Set<string>, links: CatalogLinks) {
  const power = record(settings.power_user)
  const descriptions = record(power.persona_descriptions)
  const personas = new Map(Object.entries(record(power.personas)))
  const current = settings.user_avatar
  if (typeof current === 'string' && !personas.has(current) && settings.username)
    personas.set(current, settings.username)
  const fallback = power.default_persona || current
  if (typeof fallback === 'string') ctx.defaultPersona = fallback.normalize('NFC')
  if (personas.size > 8192) throw new DomainError('BACKUP_LIMIT')
  for (const [source, value] of personas) {
    const path = `settings.json#personas/${source}`
    ctx.attempt('personas', path, () => {
      const key = avatarKey.parse(source)
      const name = personaName.parse(value)
      const item = record(descriptions[source])
      const profile = source === current ? power : {}
      const description = item.description ?? profile.persona_description ?? ''
      const position = item.position ?? profile.persona_description_position ?? 0
      const role = item.role ?? profile.persona_description_role ?? 0
      const injection = personaInjection.parse({
        position: positions.get(Number(position)),
        role: roles[Number(role)] ?? role,
        depth: item.depth ?? profile.persona_description_depth,
      })
      const book = z
        .string()
        .nullish()
        .parse(item.lorebook ?? profile.persona_description_lorebook)
        ?.normalize('NFC')
      const avatar = ctx.files.get(`User Avatars/${key}`)?.()
      const warnings = avatar ? [] : [ctx.t('缺少人设头像，保留文字资料', 'Missing persona avatar. Text only')]
      const connections = personaConnections.parse(item.connections ?? [])
      const data = { name, description: z.string().max(40000).parse(description), personaInjection: injection }
      const fingerprint = JSON.stringify([key, data, avatar && hash('sha256', avatar), book, connections])
      const id = ctx.add(
        'personas',
        path,
        name,
        () => {
          const created = ctx.store.characters.create({ ...data, avatar: avatar ? ctx.store.images.add(avatar) : null })
          if (book) links.personaBooks.set(created.id, book)
          return created.id
        },
        { fingerprint, warnings, conflict: names.has(name) },
      )
      if (!id) return
      names.add(name)
      ctx.personas.set(key, { id, name })
      for (const { type, id: target } of connections) {
        const map = type === 'group' ? ctx.groupPersonas : links.actorPersonas
        const keys = map.get(target) ?? []
        if (!keys.includes(key)) keys.push(key)
        map.set(target, keys)
      }
    })
  }
}

function importCharacters(ctx: TavernContext, settings: Fields, links: CatalogLinks) {
  if (Array.isArray(settings.tags))
    for (const row of settings.tags) {
      const { id, name } = record(row)
      if (typeof id === 'string' && typeof name === 'string' && name.trim() && name.length <= 256)
        links.tags.set(id, name.trim())
    }
  // A prior single-card import has no batch receipt. Reuse it only when both the
  // normalized definition and the portrait match one unambiguous local character.
  const originals = Map.groupBy(ctx.store.characters.list(), (card) => card.name)
  const names = new Set(originals.keys())
  const tagMap = record(settings.tag_map)
  for (const [path, read] of ctx.files) {
    const filename = /^characters\/([^/]+\.(?:png|json|charx|ya?ml|byaf))$/i.exec(path)?.[1]
    if (!filename) continue
    ctx.attempt('characters', path, () => {
      const result = decodeCard(read())
      if ('variants' in result)
        return ctx.invalid(
          'characters',
          path,
          ctx.t('含多份角色资料，请单独导入并选择版本', 'Multiple card versions. Import separately to select one'),
        )
      const { card, avatar } = result
      const warnings: string[] = []
      for (const key of strings(tagMap[filename])) {
        const tag = links.tags.get(key)
        if (tag) card.tags.push(tag)
      }
      const scripts = presetScripts(card.extensions, 'character')
      if (scripts.scripts.length || scripts.skipped)
        warnings.push(ctx.t('请在会话脚本中检查角色脚本', 'Review character scripts in session scripts'))
      if (Array.isArray(card.extensions.regex_scripts) && card.extensions.regex_scripts.length)
        warnings.push(ctx.t('请在正则规则中检查并启用卡内正则', 'Review and enable embedded regexes in Regex rules'))
      const id = ctx.add(
        'characters',
        path,
        card.name,
        () => {
          if (avatar) card.avatar = ctx.store.images.add(avatar)
          const actor = ctx.store.characters.create(card)
          const skipped = ctx.store.cardBooks.importCounts(actor)?.skipped
          if (skipped)
            warnings.push(`${ctx.t('已跳过卡内世界书条目', 'Embedded world info entries skipped')} × ${skipped}`)
          links.actors.set(filename, {
            id: actor.id,
            main: typeof card.extensions.world === 'string' ? card.extensions.world.normalize('NFC') : '',
            extra: strings(card.extensions.extraBooks),
            filters: filterSources(card.characterBook),
          })
          return actor.id
        },
        {
          warnings,
          conflict: names.has(card.name),
          matching: () => {
            const matches = originals.get(card.name)
            if (matches?.length !== 1 || (!avatar && !card.description && !card.greeting)) return
            const match = matches[0]!
            const portrait = avatar ? imagePrefix + hash('sha256', avatar) : null
            if (portrait !== match.avatar) return
            const current = ctx.store.characters.get(match.id)
            const { id, createdAt, updatedAt, archivedAt } = current
            const candidate = {
              ...card,
              avatar: portrait,
              tags: [...new Set(card.tags)],
              id,
              createdAt,
              updatedAt,
              archivedAt,
            }
            if (isDeepStrictEqual(current, candidate)) return id
          },
        },
      )
      if (id) {
        names.add(card.name)
        ctx.characters.set(filename, { id, name: card.name })
      }
    })
  }
  return names
}

export function importCatalog(ctx: TavernContext) {
  // Only the selected settings fields have native counterparts. Never copy the account settings object.
  let settings: Fields = {}
  if (ctx.files.has('settings.json'))
    ctx.attempt('personas', 'settings.json', () => {
      settings = fields.parse(ctx.json('settings.json'))
    })
  const scan = settings.world_info_settings
  const world = record(record(scan).world_info)
  ctx.globalBooks.push(...strings(world.globalSelect))
  const defaultPreset = record(settings.oai_settings).preset_settings_openai
  if (typeof defaultPreset === 'string') ctx.defaultPreset = defaultPreset.normalize('NFC')
  const links = new CatalogLinks()
  const names = importCharacters(ctx, settings, links)
  importPersonas(ctx, settings, names, links)
  if (Array.isArray(world.charLore))
    for (const row of world.charLore) {
      const { name, extraBooks } = record(row)
      if (typeof name === 'string') links.actors.get(`${name.normalize('NFC')}.png`)?.extra.push(...strings(extraBooks))
    }
  links.importBooks(ctx)
  importPresets(ctx, scan)
  importGlobalRegex(ctx, record(settings.extension_settings).regex)
  if (ctx.has('quickReplies')) importReplies(ctx)
}
