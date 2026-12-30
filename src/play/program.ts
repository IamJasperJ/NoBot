import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { operation, promptInjection } from '../../shared/generation.ts'
import type { DataPermission } from '../../shared/plugins.ts'
import { variableName } from '../../shared/variables.ts'
import type { ChatCursor, ChatStore } from '../chats/store.ts'
import { sync } from '../hooks/stages.ts'
import { Conflict, DomainError } from '../i18n/index.ts'
import { addValue, readKey, setKey } from '../variables/macros.ts'
import { VariableTurn } from '../variables/runtime.ts'
import { actorsFor } from './arguments.ts'
import { selection } from './floors.ts'
import { exportedPrompts } from './injection-exchange.ts'
import { lineText } from './schema.ts'

const text = z.string().max(40000)
const name = text.optional()
const step = z.discriminatedUnion('type', [
  promptInjection
    .omit({ content: true, id: true })
    .extend({ type: z.literal('inject'), id: name, text, once: z.boolean() }),
  z.strictObject({ type: z.literal('clearPrompts'), id: name }),
  z.strictObject({ type: z.literal('listPrompts'), format: z.enum(['object', 'pipe', 'none']) }),
  z.strictObject({ type: z.literal('value'), text }),
  z.strictObject({ type: z.literal('local'), key: text, text, declare: z.boolean() }),
  z.strictObject({ type: z.literal('read'), key: text, index: name, exists: z.boolean().optional() }),
  z.strictObject({ type: z.literal('write'), key: text, text, index: name, add: z.boolean().optional() }),
  z.strictObject({ type: z.literal('remove'), key: text }),
  z.strictObject({ type: z.literal('visibility'), excluded: z.boolean(), range: text, name }),
  z.strictObject({
    type: z.literal('line'),
    kind: z.enum(['player', 'narrator', 'character', 'comment']),
    text,
    name,
    echo: z.boolean().optional(),
  }),
  z.strictObject({
    type: z.literal('draft'),
    raw: z.boolean(),
    text,
    role: z.enum(['system', 'user', 'assistant']),
    maxTokens: z.number().int().min(1).max(65536).optional(),
  }),
  z.strictObject({ type: z.literal('generate'), name, text: text.optional() }),
])
const steps = z.array(step).min(1).max(32)
export type Program = z.infer<typeof steps>
export const programRequest = z.strictObject({ name: z.string().max(64), source: lineText })

function invalid(): never {
  throw new DomainError('INVALID_COMMAND_SEQUENCE')
}

// 插件只返回有限的操作序列。先校验全部步骤，再在事务内逐步求值，生成请求交由界面发起。
export function executeProgram(
  store: ChatStore,
  chat: ChatCursor,
  { name, source }: z.infer<typeof programRequest>,
  input = '',
  permissions?: ReadonlySet<DataPermission>,
) {
  const target = { worldId: chat.worldId, chatId: chat.id }
  const handler = store.hooks
    .snapshot()
    .matching('program', target)
    .find((r) => r.id === name)
  if (!handler) throw new DomainError('UNSUPPORTED_COMMAND')
  const parsed = steps.safeParse(sync('program', () => handler.callback(Object.freeze({ ...target, source }))))
  if (!parsed.success) invalid()
  const plan = parsed.data
  const requireAccess = (op: DataPermission) => {
    if (permissions && !permissions.has(op)) throw new DomainError('PLUGIN_ACCESS_DENIED')
  }
  requireAccess('commands.write')
  requireAccess('messages.read')
  requireAccess('variables.read')
  let writes = false
  for (const item of plan) {
    if (item.type === 'inject' || item.type === 'clearPrompts' || item.type === 'listPrompts') {
      requireAccess('prompt.inject')
      if (item.type !== 'listPrompts') writes = true
    }
    if (item.type === 'generate' || item.type === 'draft') {
      if (writes || item !== plan.at(-1)) invalid()
      if (item.type === 'draft') requireAccess('generation.draft')
      else if (permissions) invalid()
    }
    if (item.type === 'line' || item.type === 'visibility') {
      if (permissions && item.type === 'line' && item.kind === 'comment') invalid()
      requireAccess('messages.write')
      writes = true
    }
    if (item.type === 'write' || item.type === 'remove') {
      requireAccess('variables.write')
      writes = true
    }
  }
  function execute() {
    const latest = store.cursor(chat.id, chat.worldId)
    if (latest.revision !== chat.revision || latest.leaf !== chat.leaf) throw new Conflict('CHAT_REVISION_CONFLICT')
    const actors = actorsFor(store, chat)
    const locals = new Map<string, string>()
    let cursor = chat
    let result = ''
    for (const item of plan) {
      // 面板脚本只能读取会话公开变量。
      let snapshot: ReturnType<typeof store.variables.read> | undefined
      const vars = () => (snapshot ??= store.variables.read(cursor))
      const previousResult = result
      const macros = store.macros(cursor, {
        input,
        variables: permissions ? new VariableTurn(vars()).speaker(null) : undefined,
        fields: () => ({
          result: previousResult,
          local: (args) => (args.length === 1 ? locals.get(args[0]!) : undefined),
        }),
      })
      const render = (template: string, speaker?: string) => {
        const unknown = new Set<string>()
        const value = macros.message(template, 'user', speaker, unknown)
        if (unknown.size) invalid()
        return value
      }
      const named = 'name' in item && item.name !== undefined ? render(item.name).trim() : undefined
      if (named === '') invalid()
      switch (item.type) {
        case 'inject':
        case 'clearPrompts': {
          const current = store.metadata.prompts(cursor)
          const id = item.id === undefined ? (item.type === 'inject' ? randomUUID() : undefined) : render(item.id)
          if (id !== undefined && (!id.trim() || id.trim() !== id)) invalid()
          const index = current.findIndex((p) => p.id === id)
          if (item.type === 'inject' && item.text) {
            const { type: _, text, ...settings } = item
            current[index < 0 ? current.length : index] = { ...settings, id: id!, content: render(text) }
          } else if (id === undefined) current.length = 0
          else if (index >= 0) current.splice(index, 1)
          cursor = store.metadata.replacePrompts(cursor, current)
          result = item.type === 'inject' ? id! : ''
          break
        }
        case 'listPrompts': {
          const entries = exportedPrompts(store.metadata.prompts(cursor))
          result =
            item.format === 'object'
              ? JSON.stringify(entries)
              : item.format === 'none'
                ? ''
                : Object.entries(entries)
                    .map(
                      ([id, p]) =>
                        `${id}: ${p.value} (position: ${p.position}, depth: ${p.depth}, scan: ${p.scan}, role: ${p.role})`,
                    )
                    .join('\n')
          break
        }
        case 'value':
          result = render(item.text)
          break
        case 'local': {
          const key = variableName.parse(render(item.key))
          if (locals.has(key) === item.declare) invalid()
          result = render(item.text)
          locals.set(key, result)
          break
        }
        case 'read':
        case 'write':
        case 'remove': {
          const key = variableName.parse(render(item.key))
          const index = 'index' in item && item.index !== undefined ? render(item.index) : undefined
          const previous =
            item.type === 'read' || (item.type === 'write' && (item.add || index !== undefined))
              ? vars().entries.find((v) => v.characterId === null && v.name === key)?.value
              : undefined
          if (item.type === 'read') {
            result = item.exists
              ? String(previous !== undefined)
              : index === undefined
                ? (previous ?? '')
                : (readKey(previous, index) ?? invalid())
            break
          }
          let value: string | null = null
          result = ''
          if (item.type === 'write') {
            result = render(item.text)
            if (item.add) {
              if (index !== undefined) invalid()
              result = addValue(previous, result)
            }
            value = index === undefined ? result : setKey(previous, index, result)
          }
          cursor = store.variables.update(cursor, { characterId: null, name: key, value })
          break
        }
        case 'visibility': {
          const range = render(item.range).trim()
          if (item.range && !range) invalid()
          cursor = store.play.visibility(cursor, selection(range, named), item.excluded)
          result = ''
          break
        }
        case 'line': {
          const actor = item.kind === 'character' ? actors(named ?? invalid()) : undefined
          if (!actor && named !== undefined) invalid()
          const text = render(item.text, actor?.id).trim()
          const line =
            item.kind === 'character' ? { kind: item.kind, text, target: actor!.id } : { kind: item.kind, text }
          cursor = store.play.append(cursor, line, true).cursor
          result = item.echo ? text : ''
          break
        }
        case 'draft': {
          const content = render(item.text)
          const { role, maxTokens } = item
          const limits = maxTokens === undefined ? {} : { maxTokens }
          const request = item.raw
            ? { mode: 'raw', messages: [{ role, content }], ...limits }
            : { mode: 'context', role, prompt: content, ...limits }
          return { type: 'run' as const, operation: operation.parse({ type: 'quiet', request }) }
        }
        case 'generate': {
          const target = named ? actors(named, item.text === undefined).id : undefined
          const request =
            item.text === undefined
              ? { type: 'follow', target }
              : { type: 'ask', target, text: render(item.text, target), expanded: true, commandInput: true }
          return { type: 'run' as const, operation: operation.parse(request) }
        }
      }
    }
    return { type: 'completed' as const, cursor, result }
  }
  return writes ? store.transaction(execute) : execute()
}
