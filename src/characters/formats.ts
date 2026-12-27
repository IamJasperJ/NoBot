import { posix } from 'node:path'
import { parseDocument } from 'yaml'
import { z } from 'zod'
import { maxUploadBytes } from '../../shared/images.ts'
import { DomainError } from '../i18n/index.ts'
import { type CardArchive, invalidArchive, readArchive } from './archive.ts'

const record = z.record(z.string(), z.unknown())
const ref = z.string().min(1).max(1024)
const paths = z.array(ref).max(512)
const manifestSchema = z.object({
  characters: paths.min(1),
  scenarios: paths.optional(),
  author: z.object({ name: z.string().optional(), backyardURL: z.string().optional() }).optional(),
})
const line = z.object({ text: z.string() })
const scenarioSchema = z.object({
  narrative: z.string().optional(),
  firstMessages: z.array(line).optional(),
  exampleMessages: z.array(line).optional(),
  formattingInstructions: z.string().optional(),
  backgroundImage: z.string().nullish(),
})
const characterSchema = z.object({
  name: z.string().optional(),
  displayName: z.string().optional(),
  persona: z.string().optional(),
  images: z
    .array(z.object({ path: ref, label: z.string().optional() }))
    .max(512)
    .optional(),
  loreItems: z.array(z.object({ key: z.string(), value: z.string() })).optional(),
  isNSFW: z.boolean().optional(),
  extensions: record.optional(),
})

function byafText(text = '') {
  return text.replace(/(?<!\{)#?\{(user|character)\}(?!\})/gi, (_, key: string) =>
    key.toLowerCase() === 'user' ? '{{user}}' : '{{char}}',
  )
}

function pathsOnce(files: string[]) {
  if (new Set(files).size !== files.length) invalidArchive()
  return files
}

function byaf(archive: CardArchive) {
  const manifest = manifestSchema.parse(archive.json('manifest.json'))
  const scenarios = pathsOnce(manifest.scenarios ?? []).map((path) => scenarioSchema.parse(archive.json(path)))
  const primary = scenarios[0]
  const greeting = byafText(primary?.firstMessages?.[0]?.text)
  const alternatives = new Set(
    scenarios
      .slice(1)
      .map((s) => byafText(s.firstMessages?.[0]?.text))
      .filter(Boolean),
  )
  alternatives.delete(greeting)
  return pathsOnce(manifest.characters).map((path) => () => {
    const card = characterSchema.parse(archive.json(path))
    const dir = posix.dirname(path)
    const assets = (card.images ?? []).map((img, index) => ({
      type: 'icon',
      name: index === 0 ? 'main' : img.label || posix.basename(img.path),
      label: img.label,
      uri: `embedded://${dir === '.' ? img.path : `${dir}/${img.path}`}`,
      ext: posix.extname(img.path).slice(1),
    }))
    const backgrounds = new Set(scenarios.map((s) => s.backgroundImage).filter((s): s is string => !!s))
    for (const image of backgrounds)
      assets.push({
        type: 'background',
        name: posix.basename(image),
        label: undefined,
        uri: `embedded://${image}`,
        ext: posix.extname(image).slice(1),
      })
    const entries = card.loreItems?.map(({ key, value }, i) => ({
      keys: byafText(key)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
      content: byafText(value),
      insertion_order: i,
    }))
    return {
      spec: 'chara_card_v3',
      spec_version: '3.0',
      data: {
        name: card.name || card.displayName,
        description: byafText(card.persona),
        first_mes: greeting,
        alternate_greetings: [...alternatives],
        group_only_greetings: [],
        scenario: byafText(primary?.narrative),
        mes_example: primary?.exampleMessages?.map((m) => `<START>\n${byafText(m.text)}`).join('\n'),
        system_prompt: byafText(primary?.formattingInstructions),
        creator: manifest.author?.name,
        creator_notes: manifest.author?.backyardURL,
        tags: card.isNSFW ? ['nsfw'] : [],
        assets,
        extensions: { ...card.extensions, ...(card.displayName && { display_name: card.displayName }) },
        ...(entries?.length && { character_book: { entries } }),
      },
    }
  })
}

const uri = /^(?:embed(?:d)?ed:\/\/|__asset:)(.+)$/i
const assetSchema = z.looseObject({ type: z.string(), name: z.string(), uri: z.string(), ext: z.string().optional() })

// Resolve only references into this archive. External URIs remain inert metadata.
function embed(archive: CardArchive, raw: unknown) {
  const source = record.parse(raw)
  const data = record.parse(source.data)
  if (
    !(
      (source.spec === 'chara_card_v2' && source.spec_version === '2.0') ||
      (source.spec === 'chara_card_v3' && source.spec_version === '3.0')
    )
  )
    invalidArchive()
  const assets = z
    .array(assetSchema)
    .max(512)
    .parse(data.assets ?? [])
  let size = Buffer.byteLength(JSON.stringify(source))
  let avatar: Buffer | undefined
  let main = false
  for (const asset of assets) {
    const file = uri.exec(asset.uri)?.[1]
    if (!file) continue
    const bytes = archive.read(file)
    if (!bytes.length) invalidArchive()
    const ext = (asset.ext || posix.extname(file)).replace(/^\./, '').toLowerCase()
    if (!ext) invalidArchive()
    asset.ext = ext
    const type = ext === 'jpg' ? 'jpeg' : ext
    const mime = ['png', 'gif', 'webp', 'jpeg', 'avif'].includes(type) ? `image/${type}` : 'application/octet-stream'
    size += Math.ceil(bytes.length / 3) * 4
    if (size > maxUploadBytes) throw new DomainError('CARD_ARCHIVE_LIMIT')
    asset.uri = `data:${mime};base64,${bytes.toString('base64')}`
    const icon = asset.name.toLowerCase() === 'main'
    if (asset.type.toLowerCase() === 'icon' && (!avatar || (!main && icon))) {
      avatar = bytes
      main = icon
    }
  }
  if (assets.length) {
    source.spec = 'chara_card_v3'
    source.spec_version = '3.0'
    data.assets = assets
  }
  if (source.spec === 'chara_card_v3') data.group_only_greetings ??= []
  return { raw: { ...source, data }, avatar }
}

export function archiveDefinitions(input: Buffer) {
  const archive = readArchive(input)
  const sources = archive.has('card.json') ? [() => archive.json('card.json')] : byaf(archive)
  return sources.map(
    (get) => (preview: boolean) => (preview ? { raw: get(), avatar: undefined } : embed(archive, get())),
  )
}

export function readDocument(text: string): unknown {
  const value = text.replace(/^\uFEFF/, '')
  if (value.trimStart().startsWith('{') || value.trimStart().startsWith('[')) {
    try {
      return JSON.parse(value)
    } catch {
      throw new DomainError('CARD_READ_FAILED')
    }
  }
  try {
    const doc = parseDocument(value, {
      schema: 'core',
      strict: true,
      uniqueKeys: true,
      stringKeys: true,
      resolveKnownTags: false,
    })
    if (doc.errors.length || doc.warnings.length) throw new DomainError('CARD_YAML_INVALID')
    const card = record.parse(doc.toJS({ maxAliasCount: 0 }))
    if (card.description === undefined && card.context !== undefined) card.description = card.context
    return card
  } catch {
    throw new DomainError('CARD_YAML_INVALID')
  }
}
