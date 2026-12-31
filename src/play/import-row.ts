import { z } from 'zod'
import { galleryUrl } from '../../shared/clips.ts'
import { messageImages } from '../../shared/images.ts'
import { type TextFile, textFiles } from '../../shared/text-files.ts'
import { isJsonValue } from '../../shared/variables.ts'
import type { ImportedGallery } from '../chats/illustrations.ts'
import { type Fields, fields, type MessageMetadata } from '../chats/metadata.ts'
import { DomainError } from '../i18n/index.ts'
import { variableTable } from '../variables/schema.ts'

const maxTimestamp = 8640000000000000
const timestamp = z.number().int().nonnegative().max(maxTimestamp)
const sent = z.union([z.string().max(100), timestamp]).nullish()
const extensions = {
  extra: fields.nullish(),
  reasoning: z.string().max(131072).nullish(),
  reasoning_duration: z.number().finite().nullish(),
  gen_started: sent,
  gen_finished: sent,
}
const chatText = z.string().max(80000)
const chatBody = z.union([chatText, z.object({ message: chatText }).transform((item) => item.message)])
const localGallery = z
  .strictObject({ urls: z.array(galleryUrl).min(1).max(64), index: z.number().int().nonnegative() })
  .refine(({ urls, index }) => index < urls.length && new Set(urls).size === urls.length)
const messageSchema = z.object({
  nobot_gallery: localGallery.optional(),
  ...extensions,
  role: z.enum(['assistant', 'user', 'system', 'tool', 'toolResult']).optional(),
  name: z.string().trim().max(120).optional(),
  is_user: z.boolean().optional(),
  is_name: z.unknown().optional(),
  is_system: z.union([z.boolean(), z.literal('')]).nullish(),
  content: z.string().max(80000).optional(),
  nobot_images: messageImages.optional(),
  nobot_files: textFiles.optional(),
  nobot_rendered: z.string().max(80000).optional(),
  mes: chatBody.optional(),
  timestamp: timestamp.optional(),
  send_date: sent,
})
const swipeInfo = z.object({
  nobot_gallery: localGallery.optional(),
  ...extensions,
  send_date: sent,
  nobot_rendered: z.string().max(80000).optional(),
})
const swipeSchema = messageSchema.extend({
  swipe_id: z.number().int().nullish(),
  swipes: z.array(chatBody).max(50000).nullish(),
  swipe_info: z.array(swipeInfo.nullable()).max(50000).nullish(),
})
export type Swipe = {
  text: string
  timestamp: number
  original?: string
  metadata?: MessageMetadata
  gallery?: ImportedGallery
}
export interface ImportedMessage extends Swipe {
  bindByRole?: boolean
  characterId?: string
  images?: string[]
  name?: string
  excluded?: boolean
  kind?: 'narrator'
  role: 'user' | 'assistant'
  swipes?: { selected: number; items: Swipe[] }
}
// Resource IDs can only originate in the enclosing import, never in a foreign JSONL row.
export interface ChatResources {
  check(): void
  header(input: unknown): void
  character(input: unknown): string | undefined
  attachments(
    role: ImportedMessage['role'],
    extra?: Fields,
    selectedExtra?: Fields,
  ): {
    images?: string[]
    files?: TextFile[]
    gallery?: ImportedGallery
  }
}
export type ChatImportReport = {
  format?: string
  sessions?: number
  excluded: number
  system: number
  ambiguous: number
  invalidDates?: number
  emptyMessages?: number
  emptySwipes?: number
  repairedSwipes?: number
  variables?: number
  injections?: number
  metadata?: number
  reasoning?: number
}
const headerSchema = z.object({
  chat_metadata: z
    .object({
      title: z.unknown().optional(),
      variables: variableTable.nullish(),
      script_injects: fields.nullish(),
    })
    .nullish(),
})
type ExtensionInput = z.infer<typeof messageSchema>
function metadataFor(source: ExtensionInput, report: ChatImportReport, info?: ExtensionInput | null) {
  const data: MessageMetadata = source.nobot_files ? { nobot_files: source.nobot_files } : {}
  for (const key of Object.keys(extensions) as (keyof typeof extensions)[]) {
    const value = source[key] ?? info?.[key]
    if (value != null) Object.assign(data, { [key]: value })
  }
  if (info) {
    const swipe: NonNullable<MessageMetadata['swipe']> = {}
    for (const key of Object.keys(extensions) as (keyof typeof extensions)[])
      if (info[key] != null) Object.assign(swipe, { [key]: info[key] })
    if (Object.keys(swipe).length && JSON.stringify(swipe) !== JSON.stringify(data)) data.swipe = swipe
  }
  if (!Object.keys(data).length) return
  if (
    data.reasoning !== undefined ||
    data.extra?.reasoning !== undefined ||
    data.swipe?.reasoning !== undefined ||
    data.swipe?.extra?.reasoning !== undefined
  )
    report.reasoning = (report.reasoning ?? 0) + 1
  if (Object.keys(data).length > 1 || !data.extra || Object.keys(data.extra).some((k) => k !== 'type'))
    report.metadata = (report.metadata ?? 0) + 1
  return data
}

// SillyTavern uses is_system both for hidden dialogue and for service records.
// Inspect only authorship and structural markers. Never interpret an imported body as instructions.
function classify(item: z.output<typeof messageSchema>, media: boolean) {
  const { role, name, is_user: user, is_system: hidden, extra } = item
  const narrator = extra?.type === 'narrator'
  // Quiet-to-loud character replies also carry type=comment. ST names these lines explicitly.
  const namedReply = item.is_name === true && user === false && !!name
  if (
    role === 'system' ||
    role === 'tool' ||
    role === 'toolResult' ||
    extra?.uses_system_ui ||
    extra?.tool_invocations ||
    extra?.type === 'system' ||
    (extra?.type === 'comment' && !namedReply && (hidden || name === 'Note'))
  )
    return 'system'
  // ST uses a system byline for gallery messages in groups. Keep only records
  // with actual local media, never a service message masquerading as dialogue.
  if (
    !role &&
    user === false &&
    media &&
    !extra?.type &&
    !namedReply &&
    (!name || name === 'System' || name === 'Note' || name === 'SillyTavern System')
  )
    return 'media'
  if (!role && name === 'SillyTavern System' && !user && !namedReply) return 'system'
  if (hidden && !narrator) {
    if (
      (extra?.type && !(namedReply && extra.type === 'comment')) ||
      (!role && user === undefined) ||
      (!role && !user && !namedReply && (!name || name === 'System' || name === 'Note'))
    )
      return 'ambiguous'
  }
  if (role && user !== undefined && (role === 'user') !== user) throw new DomainError('INVALID_CHAT_FORMAT')
  if (narrator && !user && role !== 'user') return 'narrator'
  return role ?? (user ? 'user' : 'assistant')
}

// Restore frozen text without re-evaluating macros against a different persona, clock or variable state.
export function dialogue(source: string, timestamp: number, rendered?: string, images = false): Swipe {
  const text = rendered ?? source
  if (!images && (!source.trim() || !text.trim())) throw new DomainError('INCOMPLETE_CHAT_MESSAGE')
  return rendered === undefined ? { text, timestamp } : { text, timestamp, original: source }
}

// Historical chat files use a UTC filename timestamp, local English AM/PM, or Unix milliseconds.
const filenameDate = /^(\d{4})-(\d{1,2})-(\d{1,2})\s*@(\d{1,2})h\s*(\d{1,2})m\s*(\d{1,2})s(?:\s*(\d{1,3})ms)?$/
function sentAt(value: z.output<typeof sent>, report: ChatImportReport) {
  if (typeof value !== 'string') return value ?? undefined
  const raw = value.trim()
  if (!raw) return
  const date = filenameDate.exec(raw)
  let time: number
  if (date) {
    const parts = date.slice(1, 7).map((part) => part.padStart(2, '0'))
    const iso = `${parts.slice(0, 3).join('-')}T${parts.slice(3).join(':')}.${(date[7] ?? '0').padStart(3, '0')}Z`
    time = Date.parse(iso)
    if (Number.isFinite(time) && new Date(time).toISOString() !== iso) time = Number.NaN
  } else if (/^\d+$/.test(raw)) time = Number(raw)
  else time = Date.parse(raw.replace(/(\d)(am|pm)$/i, '$1 $2'))
  if (Number.isSafeInteger(time) && time >= 0 && time <= maxTimestamp) return time
  report.invalidDates = (report.invalidDates ?? 0) + 1
}

// Files and pictures have their own validators and size limits. Extract only
// known media fields from this freshly decoded JSONL record, never from IDs.
const mediaFields = ['files', 'file', 'fileLength', 'media', 'image', 'media_index']
function separateMedia(record: unknown): Fields | undefined {
  if (!record || typeof record !== 'object' || !('extra' in record)) return
  const { extra } = record
  if (!extra || typeof extra !== 'object' || Array.isArray(extra)) return
  let media: Fields | undefined
  for (const key of mediaFields) {
    if (!Object.hasOwn(extra, key)) continue
    const value: unknown = (extra as Record<string, unknown>)[key]
    if (!isJsonValue(value)) throw new DomainError('INVALID_CHAT_FORMAT')
    media ??= {}
    media[key] = value
    delete (extra as Record<string, unknown>)[key]
  }
  return media
}

type Row = z.infer<typeof swipeSchema>

// A valid slot owns the edited floor text. During generation ST can move its
// cursor past the persisted array. Never overwrite an unrelated completed reply.
function currentSlot(item: Row, body: string, choices: readonly string[], archive: boolean) {
  const index = item.swipe_id
  if (index != null && index >= 0 && index < choices.length) return index
  if (index != null && !archive && (index < 0 || index > choices.length)) throw new DomainError('INVALID_CHAT_FORMAT')
  if (!choices.length) return 0
  if (!body.trim()) return choices.length
  const match = index == null ? choices.indexOf(body) : choices.lastIndexOf(body)
  return match >= 0 ? match : choices.length
}

function hasFiles(item: Row) {
  return !!item.nobot_images || !!item.nobot_files?.some((file) => !file.excluded)
}

const titleSchema = z.string().trim().min(1).max(120)

export function readRow(
  input: unknown,
  first: boolean,
  archive: boolean,
  swipes: boolean,
  report: ChatImportReport,
  resources?: ChatResources,
) {
  const media = resources && separateMedia(input)
  const swipeMedia =
    resources &&
    input &&
    typeof input === 'object' &&
    'swipe_info' in input &&
    Array.isArray(input.swipe_info) &&
    input.swipe_info.length <= 50000
      ? input.swipe_info.map(separateMedia)
      : undefined
  const row = swipeSchema.safeParse(input)
  if (!row.success) throw new DomainError('INVALID_CHAT_FORMAT')
  const item = row.data
  if (resources && (item.nobot_gallery || item.swipe_info?.some((info) => info?.nobot_gallery)))
    throw new DomainError('INVALID_CHAT_FORMAT')
  const content = item.mes ?? item.content
  if (first && !item.is_system && content === undefined && item.role === undefined && item.is_user === undefined) {
    const data = headerSchema.safeParse(input)
    if (!data.success) throw new DomainError('INVALID_CHAT_FORMAT')
    const header = data.data.chat_metadata
    return { header, title: titleSchema.safeParse(header?.title).data }
  }
  const kind = classify(item, !!media || !!swipeMedia?.some(Boolean))
  if (kind === 'system' || kind === 'ambiguous') {
    report[kind]++
    return
  }
  const role = kind === 'user' ? 'user' : 'assistant'
  if ((item.nobot_images || item.nobot_files) && (resources || role !== 'user'))
    throw new DomainError('INVALID_CHAT_FORMAT')
  const recover =
    !report.format && (archive || (item.is_user !== undefined && item.role === undefined && item.mes !== undefined))
  const choices = kind === 'assistant' && item.swipes ? item.swipes : []
  if ((!item.role && item.is_user === undefined) || (content === undefined && !(recover && (choices.length || media))))
    throw new DomainError('INCOMPLETE_CHAT_MESSAGE')

  const body = content ?? ''
  const chosen = currentSlot(item, body, choices, archive)
  const selectedInfo = item.swipe_info?.[chosen]
  const assets = resources?.attachments(role, media, swipeMedia?.[chosen])
  if (kind === 'media' && !assets?.gallery) {
    report.system++
    return
  }
  if (assets) {
    item.nobot_images = assets.images
    item.nobot_files = assets.files
  }
  const baseTime = item.timestamp ?? sentAt(item.send_date, report)
  const time = baseTime ?? sentAt(selectedInfo?.send_date, report) ?? Date.now()
  let repaired = !!choices.length && (chosen === choices.length || (item.swipe_id != null && item.swipe_id !== chosen))
  const primaryGallery = assets?.gallery ?? item.nobot_gallery ?? selectedInfo?.nobot_gallery
  const hasMedia = hasFiles(item) || !!primaryGallery
  if (!recover && !body.trim() && !hasMedia) throw new DomainError('INCOMPLETE_CHAT_MESSAGE')

  // Resolve each retained option exactly once, keeping its original index for
  // media, timestamps and extra fields even when earlier blank slots disappear.
  function option(i: number): Swipe | undefined {
    const primary = i === chosen
    const info = item.swipe_info?.[i]
    const gallery = primary
      ? primaryGallery
      : swipeMedia?.[i]
        ? resources?.attachments(role, swipeMedia[i]).gallery
        : info?.nobot_gallery
    const live = primary && (!!body.trim() || hasMedia)
    const text = live ? body : (choices[i] ?? '')
    const attached = primary ? hasMedia : !!gallery
    if (!text.trim() && !attached) return
    if (primary && !live) repaired = true
    const date = live ? time : (sentAt(info?.send_date, report) ?? baseTime ?? time)
    const metadata = live ? metadataFor(item, report, info) : info ? metadataFor(info, report) : undefined
    return {
      ...dialogue(text, date, live ? item.nobot_rendered : info?.nobot_rendered, attached),
      ...(metadata && { metadata }),
      ...(gallery && { gallery }),
    }
  }
  let active = option(chosen)
  let alternatives: ImportedMessage['swipes']
  if (choices.length && (swipes || !active)) {
    const items: Swipe[] = []
    let selected = -1
    for (let i = 0; i < Math.max(choices.length, chosen + 1); i++) {
      if ((i & 255) === 0) resources?.check()
      const line = i === chosen ? active : option(i)
      if (!line) {
        if (i < choices.length && choices.length > 1) report.emptySwipes = (report.emptySwipes ?? 0) + 1
        continue
      }
      if (i === chosen || (!active && (i < chosen || selected < 0))) selected = items.length
      items.push(line)
    }
    if (!active && items.length) {
      active = items[selected]
      repaired = true
    }
    if (swipes && items.length > 1) alternatives = { items, selected }
  }
  if (!active) {
    report.emptyMessages = (report.emptyMessages ?? 0) + 1
    return
  }
  if (repaired) report.repairedSwipes = (report.repairedSwipes ?? 0) + 1
  const characterId = kind === 'assistant' ? resources?.character(input) : undefined
  const excluded = !!item.is_system || kind === 'media'
  if (excluded) report.excluded++
  const message: ImportedMessage = {
    ...active,
    role,
    name: item.name || undefined,
    ...(characterId && { characterId }),
    ...(report.format && !item.name && { bindByRole: true }),
    ...(kind === 'narrator' && { kind }),
    ...(excluded && { excluded: true }),
    ...(item.nobot_images && { images: item.nobot_images }),
    ...(alternatives && { swipes: alternatives }),
  }
  return message
}
