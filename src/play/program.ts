import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { type Operation, operation } from '../../shared/generation.ts'
import type { DataPermission } from '../../shared/plugins.ts'
import { variableName } from '../../shared/variables.ts'
import type { ChatCursor, ChatStore } from '../chats/store.ts'
import { sync } from '../hooks/stages.ts'
import { Conflict, DomainError } from '../i18n/index.ts'
import { hasMacros } from '../macros/engine.ts'
import { addValue, readKey, setKey } from '../variables/macros.ts'
import { VariableTurn } from '../variables/runtime.ts'
import { type VariableChange, variableChange } from '../variables/schema.ts'
import { actorsFor } from './arguments.ts'
import { selection } from './floors.ts'
import { exportedPrompts } from './injection-exchange.ts'
import { runProgram, type Scope } from './program-flow.ts'
import { invalid, prepareProgram } from './program-plan.ts'

import { lineText } from './schema.ts'

export type { Program } from './program-plan.ts'

export const programRequest = z.strictObject({ name: z.string().max(64), source: lineText })

// Source syntax belongs to the registered plugin. The host owns validation and atomic execution.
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
  const { plan, writes } = prepareProgram(
    sync('program', () => handler.callback(Object.freeze({ ...target, source }))),
    permissions,
  )
  function execute() {
    const latest = store.cursor(chat.id, chat.worldId)
    if (latest.revision !== chat.revision || latest.leaf !== chat.leaf) throw new Conflict('CHAT_REVISION_CONFLICT')
    const actors = actorsFor(store, chat)
    let cursor = chat
    let intent: Operation | undefined
    // A loop reads one branch snapshot. Flush its final values only at a change of anchor.
    const pending = new Map<string, VariableChange>()
    let turn: VariableTurn | undefined
    const variables = () =>
      (turn ??= permissions ? new VariableTurn(store.variables.read(cursor)) : store.variables.begin(cursor))
    const variable = (key: string) => variables().chatValue(key)
    let macros: ReturnType<typeof store.macros> | undefined
    function flush() {
      if (pending.size) {
        const changes = [...pending.values()]
        changes.sort((a, b) => Number(a.value !== null) - Number(b.value !== null))
        cursor = store.variables.updateMany(cursor, changes)
        pending.clear()
      }
      macros = undefined
      turn = undefined
    }
    let characters = 1_048_576
    // Keep the cast and history lookup for this anchor, but expose the current lexical frame on each expansion.
    let scope: Scope
    let previousResult: string
    function renderer(current: Scope, pipe: string) {
      scope = current
      previousResult = pipe
      return expand
    }
    function expand(template: string, speaker?: string) {
      let value = template
      if (hasMacros(template) || template.includes('\\{') || template.includes('\\}')) {
        macros ??= store.macros(cursor, {
          input,
          variables: variables().speaker(null),
          fields: () => ({
            result: previousResult,
            iteration: scope.index?.toString() ?? '',
            local: (args) => {
              const value = args.length === 1 ? scope.get(args[0]!) : undefined
              return typeof value === 'string' ? value : undefined
            },
          }),
        })
        const unknown = new Set<string>()
        value = macros.message(template, 'user', speaker, unknown)
        if (unknown.size) invalid()
      }
      characters -= value.length
      if (characters < 0) throw new DomainError('COMMAND_BUDGET_EXCEEDED')
      return value
    }
    const result = runProgram(plan, {
      render: renderer,
      variable,
      perform(item, render) {
        let result = ''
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
          case 'read':
          case 'write':
          case 'remove': {
            const key = variableName.parse(render(item.key))
            const index = 'index' in item && item.index !== undefined ? render(item.index) : undefined
            const previous =
              item.type === 'read' || (item.type === 'write' && (item.add || index !== undefined))
                ? variable(key)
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
            const change = variableChange.parse({ characterId: null, name: key, value })
            variables().apply(change)
            pending.set(key, change)
            break
          }
          case 'visibility': {
            const range = render(item.range).trim()
            if (item.range && !range) invalid()
            flush()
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
            flush()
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
            intent = operation.parse({ type: 'quiet', request })
            break
          }
          case 'generate': {
            const target = named ? actors(named, item.text === undefined).id : undefined
            const request =
              item.text === undefined
                ? { type: 'follow', target }
                : { type: 'ask', target, text: render(item.text, target), expanded: true, commandInput: true }
            intent = operation.parse(request)
            break
          }
        }
        return result
      },
    })
    flush()
    if (intent) return { type: 'run' as const, operation: intent }
    return { type: 'completed' as const, cursor, result }
  }
  return writes ? store.transaction(execute) : execute()
}
