import { setImmediate as yieldToServer } from 'node:timers/promises'
import { z } from 'zod'
import { messageImages } from '../../shared/images.ts'
import { type TextFile, textFiles } from '../../shared/text-files.ts'
import { localReply } from '../chats/message.ts'
import type { MessageWriter } from '../chats/message-writer.ts'
import { type Fields, fields, type MessageMetadata } from '../chats/metadata.ts'
import type { ChatParticipant } from '../chats/participant.ts'
import type { ChatCursor, ChatStore } from '../chats/store.ts'
import { DomainError } from '../i18n/index.ts'
import { expandTemplate, hasMacros } from '../macros/engine.ts'
import { participantNames } from '../macros/names.ts'
import { variableTable } from '../variables/schema.ts'
import { worldRules } from '../worlds/world.ts'

import { conversations } from './chat-formats.ts'
import { exportedPrompts } from './injection-exchange.ts'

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
const messageSchema = z.object({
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
const swipeSchema = messageSchema.extend({
  swipe_id: z.number().int().nonnegative().nullish(),
  swipes: z.array(chatBody).max(50000).nullish(),
  swipe_info: z
    .array(z.object({ ...extensions, send_date: sent, nobot_rendered: z.string().max(80000).optional() }).nullable())
    .max(50000)
    .nullish(),
})
type Swipe = {
  text: string
  timestamp: number
  original?: string
  metadata?: MessageMetadata
  illustrations?: string[]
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
  header(input: unknown): void
  character(input: unknown): string | undefined
  attachments(
    role: ImportedMessage['role'],
    extra?: Fields,
    blank?: boolean,
    selectedExtra?: Fields,
  ): {
    skip?: boolean
    images?: string[]
    files?: TextFile[]
    illustrations?: string[]
  }
}
export type ChatImportReport = {
  format?: string
  sessions?: number
  excluded: number
  system: number
  ambiguous: number
  invalidDates?: number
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
function classify(item: z.output<typeof messageSchema>) {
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
    (extra?.type === 'comment' && !namedReply && (hidden || name === 'Note')) ||
    (!role && name === 'SillyTavern System' && !user && !namedReply)
  )
    return 'system'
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
function dialogue(source: string, timestamp: number, rendered?: string, images = false): Swipe {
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

// Import only dialogue from JSONL. Ignore external IDs, tool calls, hidden prompts, and branch references.
export function readHistory(source: string, swipes = true) {
  return readChatFile(source, swipes).messages
}

export function readChatFile(source: string, swipes = true, resources?: ChatResources) {
  const chats = readConversations(source, swipes, resources)
  if (chats.length !== 1) throw new DomainError('INVALID_CHAT_FORMAT')
  return chats[0]!
}

export function readConversations(source: string, swipes: boolean, resources?: ChatResources) {
  let remaining = 50000
  return conversations(source).map(({ format, rows }) => {
    let title: string | undefined
    const state: { variables?: Fields; injections?: Fields } = {}
    const items: ImportedMessage[] = []
    const report: ChatImportReport = { excluded: 0, system: 0, ambiguous: 0 }
    if (format) report.format = format
    let header = true
    for (const input of rows) {
      const row = swipeSchema.safeParse(input)
      if (!row.success) throw new DomainError('INVALID_CHAT_FORMAT')
      const item = row.data
      const content = item.mes ?? item.content
      const isHeader =
        header && !item.is_system && content === undefined && item.role === undefined && item.is_user === undefined
      header = false
      if (isHeader) {
        const headerData = headerSchema.safeParse(input)
        if (!headerData.success) throw new DomainError('INVALID_CHAT_FORMAT')
        resources?.header(input)
        const meta = headerData.data.chat_metadata
        const name = z.string().trim().min(1).max(120).safeParse(meta?.title)
        if (name.success) title = name.data
        if (meta?.variables && Object.keys(meta.variables).length) {
          state.variables = meta.variables
          report.variables = Object.keys(meta.variables).length
        }
        if (meta?.script_injects && Object.keys(meta.script_injects).length) {
          state.injections = meta.script_injects
          report.injections = Object.keys(meta.script_injects).length
        }
        continue
      }
      const kind = classify(item)
      if (kind === 'system' || kind === 'ambiguous') {
        report[kind]++
        continue
      }
      const role = kind === 'narrator' ? 'assistant' : kind
      if ((item.nobot_images || item.nobot_files) && role !== 'user') throw new DomainError('INVALID_CHAT_FORMAT')
      if (content === undefined || (!item.role && item.is_user === undefined))
        throw new DomainError('INCOMPLETE_CHAT_MESSAGE')
      const chosen = item.swipe_id ?? Math.max(0, item.swipes?.indexOf(content) ?? 0)
      const selectedInfo = item.swipe_info?.[chosen]
      let characterId: string | undefined
      let illustrations: string[] | undefined
      if (resources) {
        if (item.nobot_images || item.nobot_files) throw new DomainError('INVALID_CHAT_FORMAT')
        if (kind === 'assistant') characterId = resources.character(input)
        const assets = resources.attachments(
          role,
          item.extra ?? undefined,
          !content.trim(),
          selectedInfo?.extra ?? undefined,
        )
        if (assets.skip) continue
        item.nobot_images = assets.images
        item.nobot_files = assets.files
        illustrations = assets.illustrations
      }
      const time =
        item.timestamp ?? sentAt(item.send_date, report) ?? sentAt(selectedInfo?.send_date, report) ?? Date.now()
      const metadata = metadataFor(item, report, selectedInfo)
      const message: ImportedMessage = {
        ...(characterId && { characterId }),
        ...(illustrations && { illustrations }),
        ...(metadata && { metadata }),
        name: item.name || undefined,
        ...(format && !item.name && { bindByRole: true }),
        role,
        ...(kind === 'narrator' && { kind }),
        ...(item.is_system && { excluded: true }),
        ...(item.nobot_images && { images: item.nobot_images }),
        ...dialogue(
          content,
          time,
          item.nobot_rendered,
          !!item.nobot_images || !!item.nobot_files?.some((f) => !f.excluded),
        ),
      }
      if (message.excluded) report.excluded++
      if (swipes && kind === 'assistant' && item.swipes && item.swipes.length > 1) {
        // The active message may have been edited since the swipe array was last synchronized.
        if (chosen >= item.swipes.length) throw new DomainError('INVALID_CHAT_FORMAT')
        const choices: Swipe[] = []
        let selected = 0
        for (const [i, text] of item.swipes.entries()) {
          if (i === chosen) {
            selected = choices.length
            choices.push({
              ...dialogue(content, time, item.nobot_rendered),
              metadata,
              ...(illustrations && { illustrations }),
            })
          } else if (text.trim()) {
            const info = item.swipe_info?.[i]
            const media = info?.extra && resources?.attachments(role, info.extra).illustrations
            choices.push({
              ...(media && { illustrations: media }),
              ...dialogue(text, sentAt(info?.send_date, report) ?? time, info?.nobot_rendered),
              metadata: info ? metadataFor(info, report) : undefined,
            })
          }
        }
        if (choices.length > 1) message.swipes = { selected, items: choices }
      }
      remaining -= message.swipes?.items.length ?? 1
      if (remaining < 0) throw new DomainError('CHAT_IMPORT_TOO_LARGE')
      items.push(message)
    }
    if (!items.length) throw new DomainError('EMPTY_CHAT_IMPORT')
    return { title, messages: items, report, state }
  })
}

// Build the name index once. Ambiguous names stay unbound rather than impersonating a local character.
export function importMessages(
  writer: MessageWriter,
  chat: ChatCursor,
  members: ChatParticipant[],
  history: ImportedMessage[],
  illustrate: (id: number, urls: string[]) => void,
) {
  const people = new Map<string, ChatParticipant | null>()
  const controllers = new Map<string, ChatParticipant | null>()
  for (const member of members) {
    const key = `${member.controller}/${member.data.name}`
    people.set(key, people.has(key) ? null : member)
    if (member.controller) controllers.set(member.controller, controllers.has(member.controller) ? null : member)
  }
  const actors = members
    .filter((m) => m.controller === 'ai')
    .map(({ id, muted, data }) => ({ id, muted, name: data.name, char: data.v3?.nickname || data.name }))
  const user =
    members.find((m) => m.controller === 'human')?.data.name ??
    history.find((m) => !m.excluded && m.role === 'user' && m.name)?.name ??
    'User'
  const defaultChar =
    actors[0]?.char ?? history.find((m) => !m.excluded && !m.kind && m.role === 'assistant' && m.name)?.name ?? 'NoBot'
  const seed = `${chat.worldId}/${chat.id}`
  // Bound expansion to the JSONL input budget so small templates cannot exhaust storage during a bulk import.
  let remainingExpansion = 10_000_000
  // Imported lines and swipes use only public names and their own timestamps. No private fields, variables or plugins.
  function freeze(line: Swipe, item: ImportedMessage, speaker?: ChatParticipant) {
    if (line.original !== undefined || !hasMacros(line.text)) return line
    const char = item.role === 'assistant' ? speaker?.data.v3?.nickname || item.name || defaultChar : defaultChar
    const vars = participantNames(user, char, actors, item.role === 'assistant' ? speaker?.id : actors[0]?.id)
    const text = expandTemplate(line.text, vars, undefined, undefined, {
      seed,
      now: line.timestamp,
      randomSeed: String(line.timestamp),
    })
    remainingExpansion -= Math.max(0, text.length - line.text.length)
    if (text.length > 80000 || remainingExpansion < 0) throw new DomainError('PROMPT_EXPANSION_TOO_LARGE')
    return dialogue(
      line.text,
      line.timestamp,
      text,
      !!item.images || !!item.metadata?.nobot_files?.some((f) => !f.excluded),
    )
  }
  let leaf: number | null = null
  for (const item of history) {
    const key = `${item.role === 'user' ? 'human' : 'ai'}/${item.name}`
    const speaker = item.characterId
      ? members.find((member) => member.controller === 'ai' && member.characterId === item.characterId)
      : item.bindByRole
        ? (controllers.get(item.role === 'user' ? 'human' : 'ai') ?? undefined)
        : item.name && !item.kind
          ? (people.get(key) ?? undefined)
          : undefined
    const author = { speaker, name: item.name, kind: item.kind, imported: true, excluded: item.excluded }
    if (item.role === 'user') {
      const line = freeze(item, item, speaker)
      leaf = writer.save(chat, leaf, {
        ...author,
        role: 'user',
        metadata: item.metadata,
        text: line.text,
        original: line.original,
        time: item.timestamp,
        images: item.images,
      })
      continue
    }
    const parent: number | null = leaf
    const append = (choice: Swipe): number => {
      const line = freeze(choice, item, speaker)
      const id = writer.save(chat, parent, {
        ...author,
        role: 'assistant',
        metadata: choice.metadata,
        original: line.original,
        steps: [localReply(line.text, line.timestamp)],
      })
      if (choice.illustrations) illustrate(id, choice.illustrations)
      return id
    }
    if (!item.swipes) {
      leaf = append(item)
      continue
    }
    if (!worldRules(chat.worldId).allowBranches) throw new DomainError('BRANCHING_DISABLED')
    const { items, selected } = item.swipes
    if (!items[selected]) throw new DomainError('INVALID_CHAT_FORMAT')
    for (const [i, line] of items.entries()) {
      const id = append(line)
      if (i === selected) leaf = id
    }
  }
  return leaf
}

export function exportHistory(
  store: ChatStore,
  chat: ChatCursor,
  format: 'jsonl' | 'text',
  includeSwipes = false,
  includeExcluded = false,
  includeMetadata = false,
) {
  const title = store.options(chat).title
  const members = store.participants.summary(chat)
  const user = members.find((p) => p.controller === 'human')?.data.name ?? 'User'
  const actor = members.find((p) => p.controller === 'ai')?.data.name ?? 'NoBot'
  const metadata =
    includeMetadata && format === 'jsonl'
      ? {
          variables: store.variables.values(chat, null),
          script_injects: { ...store.metadata.injections(chat), ...exportedPrompts(store.metadata.prompts(chat)) },
        }
      : {}
  const firstLine =
    format === 'text'
      ? `${title}\n\n`
      : `${JSON.stringify({ user_name: user, character_name: actor, chat_metadata: { title, ...metadata } })}\n`
  const rows = store.timeline.exportRows(chat, {
    swipes: format === 'jsonl' && includeSwipes && worldRules(chat.worldId).allowBranches,
    excluded: format === 'jsonl' && includeExcluded,
    metadata: format === 'jsonl' && includeMetadata,
  })
  const bytes = new TextEncoder()
  let yielded = performance.now()
  let cancelled = false
  return new ReadableStream<Uint8Array>({
    start(out) {
      out.enqueue(bytes.encode(firstLine))
    },
    async pull(out) {
      // A fast consumer can pull repeatedly in the same microtask queue. Give other requests a turn.
      if (performance.now() - yielded >= 5) {
        await yieldToServer()
        if (cancelled) return
        yielded = performance.now()
      }
      let page = ''
      for (let i = 0; i < 100 && page.length < 65536; i++) {
        const { done, value } = rows.next()
        if (done) {
          if (page) out.enqueue(bytes.encode(page))
          out.close()
          return
        }
        const name = value.name || (value.user ? user : actor)
        page +=
          format === 'text'
            ? `${name}\n${[value.text, ...(value.images ?? [])].filter(Boolean).join('\n')}\n\n`
            : `${JSON.stringify({
                name,
                mes:
                  value.user && !value.text.trim() && !value.images && !value.metadata?.nobot_files
                    ? '[Text attachments omitted]'
                    : value.text,
                nobot_rendered: value.rendered,
                nobot_images: value.images,
                is_user: value.user,
                role: value.user ? 'user' : 'assistant',
                is_system: value.excluded,
                ...value.metadata,
                ...(value.metadata?.extra?.type === 'comment' && { is_name: true }),
                ...(value.narrator && { extra: { ...value.metadata?.extra, type: 'narrator' } }),
                send_date: new Date(value.timestamp).toISOString(),
                timestamp: value.timestamp,
                ...value.swipes,
              })}\n`
      }
      out.enqueue(bytes.encode(page))
    },
    cancel() {
      cancelled = true
      rows.return()
    },
  })
}
