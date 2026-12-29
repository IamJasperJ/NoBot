import { type Operation, operation } from '../../shared/generation.ts'
import type { ChatCursor, ChatStore } from '../chats/store.ts'
import { invalid, sync } from '../hooks/stages.ts'
import { DomainError } from '../i18n/index.ts'
import type { VariableChange } from '../variables/schema.ts'
import { type ManualLine, manualLine } from './schema.ts'

export const builtinCommands = new Set([
  'ask',
  'send',
  'sys',
  'narrator',
  'comment',
  'sendas',
  'hide',
  'unhide',
  'checkpoint',
  'setvar',
  'delvar',
  'trigger',
  'impersonate',
  'regenerate',
  'auto',
  'continue',
  'summarize',
])

type Action =
  | { type: 'line'; line: ManualLine }
  | { type: 'run'; operation: Operation }
  | { type: 'visibility'; id: number; excluded: boolean }
  | { type: 'checkpoint'; name: string }
  | { type: 'variable'; change: VariableChange }

function positive(value: string) {
  if (!/^\d+$/.test(value) || Number(value) < 1 || !Number.isSafeInteger(Number(value)))
    throw new DomainError('POSITIVE_INTEGER_REQUIRED')
  return Number(value)
}

function unquote(value: string) {
  return value.startsWith('"') && value.endsWith('"') ? value.slice(1, -1) : value
}

// Only parse commands that the client submits explicitly.
// Treat chat messages, character cards, and model output as data.
export function parseCommand(store: ChatStore, chat: ChatCursor, template: string, input = ''): Action {
  const cast = store.participants.summary(chat)
  const actors = cast.filter((p) => p.controller === 'ai')
  function target(value: string) {
    const key = unquote(value.trim())
    const direct = actors.find((p) => p.id === key)
    if (direct) return direct.id
    const matches = actors.filter((p) => p.data.name === key)
    if (matches.length !== 1) throw new DomainError('AMBIGUOUS_PARTICIPANT')
    return matches[0]!.id
  }
  const run = (value: unknown): Action => {
    const parsed = operation.parse(value)
    const prepared = parsed.type === 'ask' ? { ...parsed, expanded: true } : parsed
    return { type: 'run', operation: prepared }
  }
  const line = (value: unknown): Action => ({ type: 'line', line: manualLine.parse(value) })
  // Identify the command first so a leading slash in a substitution cannot change the operation.
  const match = /^\/([a-z][\w.-]*)(?:\s+([\s\S]*))?$/i.exec(template.trim())
  const name = match?.[1]?.toLowerCase()
  const text = store
    .macros(chat, { input })
    .message(match ? (match[2] ?? '') : template, 'user')
    .trim()
  if (!name && template.trim().startsWith('/')) throw new DomainError('UNSUPPORTED_COMMAND')
  switch (name) {
    case undefined:
    case 'ask':
      return run({ type: 'ask', text })
    case 'send':
      return line({ kind: 'player', text })
    case 'sys':
    case 'narrator':
      return line({ kind: 'narrator', text })
    case 'comment':
      return line({ kind: 'comment', text })
    case 'sendas': {
      const parts = /^name=("[^"]+"|\S+)\s+([\s\S]+)$/i.exec(text)
      if (!parts) throw new DomainError('INVALID_SEND_AS_COMMAND')
      return line({ kind: 'character', target: target(parts[1]!), text: parts[2] })
    }
    case 'hide':
    case 'unhide':
      return { type: 'visibility', id: positive(text), excluded: name === 'hide' }
    case 'setvar':
    case 'delvar': {
      const parts = /^(?:name=("[^"]+"|\S+)\s+)?(\S+)(?:\s+([\s\S]*))?$/.exec(text)
      if (!parts || (name === 'setvar') !== (parts[3] !== undefined)) throw new DomainError('INVALID_VARIABLE')
      const id = parts[1] ? target(parts[1]) : null
      const characterId = id ? actors.find((a) => a.id === id)!.characterId : null
      return { type: 'variable', change: { characterId, name: parts[2]!, value: parts[3] ?? null } }
    }
    case 'checkpoint':
      return { type: 'checkpoint', name: text }
    case 'trigger':
      return run({ type: 'follow', target: text ? target(text) : undefined })
    case 'impersonate':
      return run({ type: 'impersonate', hint: text || undefined })
    case 'regenerate':
      return run({ type: 'retry', mode: 'regenerate', id: text ? positive(text) : chat.leaf })
    case 'auto':
      return run({ type: 'auto', count: positive(text) })
    case 'continue':
    case 'summarize':
      if (text) throw new DomainError('UNEXPECTED_COMMAND_ARGUMENT')
      return run({ type: name })
    default: {
      const target = { worldId: chat.worldId, chatId: chat.id }
      const handler = store.hooks
        .snapshot()
        .matching('command', target)
        .find((r) => r.id === name)
      if (!handler) throw new DomainError('UNSUPPORTED_COMMAND')
      const result = sync('command', () => handler.callback(Object.freeze({ ...target, name, text })))
      if (result?.type === 'line') {
        const parsed = manualLine.safeParse(result.line)
        if (parsed.success) return { type: 'line', line: parsed.data }
      }
      if (result?.type === 'run') {
        const parsed = operation.safeParse(result.operation)
        if (parsed.success) return { type: 'run', operation: parsed.data }
      }
      invalid()
    }
  }
}
