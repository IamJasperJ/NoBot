import { type Operation, operation } from '../../shared/generation.ts'
import type { ChatCursor, ChatStore } from '../chats/store.ts'
import { invalid, sync } from '../hooks/stages.ts'
import { DomainError } from '../i18n/index.ts'
import type { VariableChange } from '../variables/schema.ts'
import { actorsFor, argumentsFor, singleCommand } from './arguments.ts'
import { type Selection, selection } from './floors.ts'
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
  'draft',
])

type Action =
  | { type: 'line'; line: ManualLine }
  | { type: 'run'; operation: Operation }
  | { type: 'visibility'; target: Selection; excluded: boolean }
  | { type: 'program'; name: string; source: string; input: string }
  | { type: 'checkpoint'; name: string }
  | { type: 'variable'; change: VariableChange }

function positive(value: string) {
  if (!/^\d+$/.test(value) || Number(value) < 1 || !Number.isSafeInteger(Number(value)))
    throw new DomainError('POSITIVE_INTEGER_REQUIRED')
  return Number(value)
}

// Only parse commands that the client submits explicitly.
// Treat chat messages, character cards, and model output as data.
export function parseCommand(store: ChatStore, chat: ChatCursor, template: string, input = ''): Action {
  const run = (value: unknown): Action => {
    const parsed = operation.parse(value)
    return { type: 'run', operation: parsed.type === 'ask' ? { ...parsed, expanded: true } : parsed }
  }
  const line = (value: unknown): Action => ({ type: 'line', line: manualLine.parse(value) })
  // Identify the command first so a leading slash in a substitution cannot change the operation.
  const match = /^\/([a-z][\w.-]*)(?:\s+([\s\S]*))?$/i.exec(template.trim())
  const name = match?.[1]?.toLowerCase()
  if (!name && template.trim().startsWith('/')) throw new DomainError('UNSUPPORTED_COMMAND')
  const raw = match ? (match[2] ?? '') : template
  if (
    name &&
    store.hooks
      .snapshot()
      .matching('program', { worldId: chat.worldId, chatId: chat.id })
      .some((r) => r.id === name)
  )
    return { type: 'program', name, source: raw, input }
  const keys =
    name === 'hide' || name === 'unhide'
      ? ['name', 'id']
      : name === 'setvar' || name === 'delvar'
        ? ['name', 'key']
        : name && ['ask', 'sendas', 'trigger'].includes(name)
          ? ['name']
          : []
  const { args, rest } = argumentsFor(name ? singleCommand(raw) : raw, keys)
  const macros = store.macros(chat, { input })
  const render = (value: string, actor?: string) => macros.message(value, 'user', actor).trim()
  const option = (key: string) => {
    if (!args.has(key)) return
    const value = render(args.get(key)!)
    if (!value) throw new DomainError('UNEXPECTED_COMMAND_ARGUMENT')
    return value
  }
  const speaker = option('name')
  const visibility = name === 'hide' || name === 'unhide'
  const actor = speaker && !visibility ? actorsFor(store, chat)(speaker) : undefined
  const text = render(rest, actor?.id)
  switch (name) {
    case undefined:
    case 'ask':
      if (actor && !rest) return run({ type: 'follow', target: actor.id })
      return run({
        type: 'ask',
        text,
        ...(name === 'ask' && { commandInput: true }),
        ...(actor && { target: actor.id }),
      })
    case 'send':
      return line({ kind: 'player', text })
    case 'sys':
    case 'narrator':
      return line({ kind: 'narrator', text })
    case 'comment':
      return line({ kind: 'comment', text })
    case 'sendas':
      if (!actor) throw new DomainError('INVALID_SEND_AS_COMMAND')
      return line({ kind: 'character', target: actor.id, text })
    case 'hide':
    case 'unhide':
      if (rest && !text) throw new DomainError('INVALID_MESSAGE_RANGE')
      return { type: 'visibility', target: selection(text, speaker, option('id')), excluded: name === 'hide' }
    case 'setvar':
    case 'delvar': {
      const key = option('key')
      const parts = key ? [text, key, text || undefined] : /^(\S+)(?:\s+([\s\S]*))?$/.exec(text)
      if (!parts || (name === 'setvar') !== (parts[2] !== undefined)) throw new DomainError('INVALID_VARIABLE')
      const characterId = actor?.characterId ?? null
      return { type: 'variable', change: { characterId, name: parts[1]!, value: parts[2] ?? null } }
    }
    case 'checkpoint':
      return { type: 'checkpoint', name: text }
    case 'trigger':
      if (actor && text) throw new DomainError('UNEXPECTED_COMMAND_ARGUMENT')
      return run({
        type: 'follow',
        target: actor?.id ?? (text ? actorsFor(store, chat)(text.replace(/^"(.*)"$/, '$1'), true).id : undefined),
      })
    case 'draft':
      return run({ type: 'quiet', request: { mode: 'context', prompt: text } })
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
