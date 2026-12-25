import { setImmediate as yieldToServer } from 'node:timers/promises'
import { z } from 'zod'
import { localReply } from '../chats/message.ts'
import type { MessageWriter } from '../chats/message-writer.ts'
import type { ChatParticipant } from '../chats/participant.ts'
import type { ChatCursor, ChatStore } from '../chats/store.ts'
import { DomainError } from '../i18n/index.ts'
import { worldRules } from '../worlds/world.ts'

const timestamp = z.number().int().nonnegative().max(8640000000000000)
const sent = z.union([z.string().max(100), timestamp]).nullish()
const messageSchema = z.object({
  role: z.enum(['assistant', 'user']).optional(),
  name: z.string().trim().max(120).optional(),
  is_user: z.boolean().optional(),
  is_system: z.boolean().optional(),
  content: z.string().max(80000).optional(),
  mes: z.string().max(80000).optional(),
  timestamp: timestamp.optional(),
  send_date: sent,
})
const swipeSchema = messageSchema.extend({
  swipe_id: z.number().int().nonnegative().nullish(),
  swipes: z.array(z.string().max(80000)).max(50000).nullish(),
  swipe_info: z
    .array(z.object({ send_date: sent }).nullable())
    .max(50000)
    .nullish(),
})
type Swipe = { text: string; timestamp: number }
export interface ImportedMessage {
  name?: string
  role: 'user' | 'assistant'
  text: string
  timestamp: number
  swipes?: { selected: number; items: Swipe[] }
}

function sentAt(value: string | number | null | undefined, fallback: number) {
  const time = typeof value === 'string' ? Date.parse(value) : value
  return time != null && Number.isFinite(time) && time >= 0 ? time : fallback
}

// Import only dialogue from JSONL. Ignore external IDs, tool calls, hidden prompts, and branch references.
export function readHistory(source: string, swipes = true) {
  return readChatFile(source, swipes).messages
}

export function readChatFile(source: string, swipes = true) {
  let title: string | undefined
  const items: ImportedMessage[] = []
  let remaining = 50000
  const lines = source.replace(/^\uFEFF/, '').split(/\r?\n/, 50003)
  if (lines.at(-1) === '') lines.pop()
  if (lines.length > 50001) throw new DomainError('CHAT_IMPORT_TOO_LARGE')
  let header = true
  for (const line of lines) {
    if (!line.trim()) continue
    let input: unknown
    try {
      input = JSON.parse(line)
    } catch {
      throw new DomainError('INVALID_JSONL')
    }
    const row = (swipes ? swipeSchema : messageSchema).safeParse(input)
    if (!row.success) throw new DomainError('INVALID_CHAT_FORMAT')
    const item: z.output<typeof swipeSchema> = row.data
    const content = item.mes ?? item.content
    const metadata = header && content === undefined && item.role === undefined && item.is_user === undefined
    header = false
    if (metadata) {
      const headerData = z
        .object({ chat_metadata: z.object({ title: z.string().trim().min(1).max(120) }) })
        .safeParse(input)
      if (headerData.success) title = headerData.data.chat_metadata.title
      continue
    }
    if (item.is_system) continue
    if (!content?.trim() || (!item.role && item.is_user === undefined)) throw new DomainError('INCOMPLETE_CHAT_MESSAGE')
    const time = item.timestamp ?? sentAt(item.send_date, Date.now())
    const message: ImportedMessage = {
      name: item.name || undefined,
      role: item.role ?? (item.is_user ? 'user' : 'assistant'),
      text: content,
      timestamp: time,
    }
    if (message.role === 'assistant' && item.swipes && item.swipes.length > 1) {
      // The active message may have been edited since the swipe array was last synchronized.
      const chosen = item.swipe_id ?? Math.max(0, item.swipes.indexOf(content))
      if (chosen >= item.swipes.length) throw new DomainError('INVALID_CHAT_FORMAT')
      const choices: Swipe[] = []
      let selected = 0
      for (const [i, text] of item.swipes.entries()) {
        if (i === chosen) {
          selected = choices.length
          choices.push({ text: content, timestamp: time })
        } else if (text.trim()) choices.push({ text, timestamp: sentAt(item.swipe_info?.[i]?.send_date, time) })
      }
      if (choices.length > 1) message.swipes = { selected, items: choices }
    }
    remaining -= message.swipes?.items.length ?? 1
    if (remaining < 0) throw new DomainError('CHAT_IMPORT_TOO_LARGE')
    items.push(message)
  }
  if (!items.length) throw new DomainError('EMPTY_CHAT_IMPORT')
  return { title, messages: items }
}

// Build the name index once. Ambiguous names stay unbound rather than impersonating a local character.
export function importMessages(
  writer: MessageWriter,
  chat: ChatCursor,
  members: ChatParticipant[],
  history: ImportedMessage[],
) {
  const people = new Map<string, ChatParticipant | null>()
  for (const member of members) {
    const key = `${member.controller}/${member.data.name}`
    people.set(key, people.has(key) ? null : member)
  }
  let leaf: number | null = null
  for (const item of history) {
    const key = `${item.role === 'user' ? 'human' : 'ai'}/${item.name}`
    const speaker = item.name ? (people.get(key) ?? undefined) : undefined
    const author = { speaker, name: item.name, imported: true }
    if (item.role === 'user') {
      leaf = writer.save(chat, leaf, { ...author, role: 'user', text: item.text, time: item.timestamp })
      continue
    }
    const parent: number | null = leaf
    const append = (line: Swipe): number =>
      writer.save(chat, parent, { ...author, role: 'assistant', steps: [localReply(line.text, line.timestamp)] })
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

export function exportHistory(store: ChatStore, chat: ChatCursor, format: 'jsonl' | 'text', includeSwipes = false) {
  const title = store.options(chat).title
  const members = store.participants.summary(chat)
  const user = members.find((p) => p.controller === 'human')?.data.name ?? 'User'
  const actor = members.find((p) => p.controller === 'ai')?.data.name ?? 'NoBot'
  const firstLine =
    format === 'text'
      ? `${title}\n\n`
      : `${JSON.stringify({ user_name: user, character_name: actor, chat_metadata: { title } })}\n`
  const rows = store.timeline.visible(
    chat,
    format === 'jsonl' && includeSwipes && worldRules(chat.worldId).allowBranches,
  )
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
            ? `${name}\n${value.text}\n\n`
            : `${JSON.stringify({
                name,
                mes: value.text,
                is_user: value.user,
                is_system: false,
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
