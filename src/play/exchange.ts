import { setImmediate as yieldToServer } from 'node:timers/promises'
import { localReply } from '../chats/message.ts'
import type { MessageWriter } from '../chats/message-writer.ts'
import type { Fields } from '../chats/metadata.ts'
import type { ChatParticipant } from '../chats/participant.ts'
import type { ChatCursor, ChatStore } from '../chats/store.ts'
import { DomainError } from '../i18n/index.ts'
import { expandTemplate, hasMacros } from '../macros/engine.ts'
import { participantNames } from '../macros/names.ts'
import { worldRules } from '../worlds/world.ts'

import { conversations } from './chat-formats.ts'
import {
  type ChatImportReport,
  type ChatResources,
  dialogue,
  type ImportedMessage,
  readRow,
  type Swipe,
} from './import-row.ts'
import { exportedPrompts } from './injection-exchange.ts'

export type { ChatImportReport, ChatResources, ImportedMessage } from './import-row.ts'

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
    let first = true
    let archive = !!resources
    for (const input of rows) {
      resources?.check()
      const row = readRow(input, first, archive, swipes, report, resources)
      first = false
      if (!row) continue
      if ('header' in row) {
        resources?.header(input)
        const meta = row.header
        if (meta) archive = true
        title = row.title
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
      const message = row
      remaining -= message.swipes?.items.length ?? 1
      if (remaining < 0) throw new DomainError('CHAT_IMPORT_TOO_LARGE')
      items.push(message)
    }
    if (!items.length && !resources) throw new DomainError('EMPTY_CHAT_IMPORT')
    return { title, messages: items, report, state }
  })
}

// Build the name index once. Ambiguous names stay unbound rather than impersonating a local character.
export function importMessages(
  writer: MessageWriter,
  chat: ChatCursor,
  members: ChatParticipant[],
  history: ImportedMessage[],
  check?: () => void,
) {
  const people = new Map<string, ChatParticipant | null>()
  const controllers = new Map<string, ChatParticipant | null>()
  for (const member of members) {
    const key = `${member.controller}/${member.data.name}`
    people.set(key, people.has(key) ? null : member)
    if (member.controller) controllers.set(member.controller, controllers.has(member.controller) ? null : member)
  }
  const actorIds = new Map(members.filter((m) => m.controller === 'ai').map((member) => [member.characterId, member]))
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
      !!line.gallery || !!item.images || !!item.metadata?.nobot_files?.some((f) => !f.excluded),
    )
  }
  let leaf: number | null = null
  for (const item of history) {
    check?.()
    const key = `${item.role === 'user' ? 'human' : 'ai'}/${item.name}`
    const speaker = item.characterId
      ? actorIds.get(item.characterId)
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
        gallery: item.gallery,
      })
      continue
    }
    const parent: number | null = leaf
    const append = (choice: Swipe): number => {
      const line = freeze(choice, item, speaker)
      return writer.save(chat, parent, {
        ...author,
        role: 'assistant',
        metadata: choice.metadata,
        original: line.original,
        gallery: choice.gallery,
        steps: [localReply(line.text, line.timestamp)],
      })
    }
    if (!item.swipes) {
      leaf = append(item)
      continue
    }
    if (!worldRules(chat.worldId).allowBranches) throw new DomainError('BRANCHING_DISABLED')
    const { items, selected } = item.swipes
    if (!items[selected]) throw new DomainError('INVALID_CHAT_FORMAT')
    for (const [i, line] of items.entries()) {
      if ((i & 255) === 0) check?.()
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
    galleries: format === 'jsonl',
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
                  value.user && !value.text.trim() && !value.images && !value.gallery && !value.metadata?.nobot_files
                    ? '[Text attachments omitted]'
                    : value.text,
                nobot_rendered: value.rendered,
                nobot_images: value.images,
                nobot_gallery: value.gallery,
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
