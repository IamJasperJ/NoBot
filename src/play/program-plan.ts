import { z } from 'zod'
import { promptInjection } from '../../shared/generation.ts'
import type { DataPermission } from '../../shared/plugins.ts'
import { variableName } from '../../shared/variables.ts'
import { DomainError } from '../i18n/index.ts'

const text = z.string().max(40000)
const name = text.optional()

const condition = z
  .strictObject({
    left: text,
    rule: z.enum([
      'truthy',
      'not',
      'equal',
      'different',
      'contains',
      'excludes',
      'above',
      'below',
      'atLeast',
      'atMost',
    ]),
    right: name,
  })
  .refine(({ rule, right }) => (rule === 'truthy' || rule === 'not') === (right === undefined))
const args = z.record(variableName, text).refine((value) => Object.keys(value).length <= 32)
const body = z.array(z.unknown()).min(1).max(32)
const step = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('branch'), condition, body, otherwise: body.optional() }),
  z.strictObject({ type: z.literal('while'), condition, body }),
  z.strictObject({ type: z.literal('repeat'), count: text, body }),
  z.strictObject({ type: z.literal('break'), text: name }),
  z.strictObject({ type: z.literal('define'), key: variableName, parameters: args, body }),
  z.strictObject({ type: z.literal('call'), key: variableName, arguments: args }),
  z.strictObject({ type: z.literal('invoke'), parameters: args, body }),
  z.strictObject({
    type: z.literal('calculate'),
    operator: z.enum(['add', 'subtract', 'multiply', 'divide', 'modulo', 'minimum', 'maximum']),
    values: z.array(text).min(1).max(64),
  }),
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

type Block<T> = T extends { body: unknown[] }
  ? Omit<T, 'body' | 'otherwise'> & { body: Program; otherwise?: Program }
  : T
export type Program = Block<z.output<typeof step>>[]
export type Condition = z.output<typeof condition>
export type Calculation = Extract<Program[number], { type: 'calculate' }>

export function invalid(): never {
  throw new DomainError('INVALID_COMMAND_SEQUENCE')
}

// Validate all branches before the first effect, even when the first condition is false.
// Decode one level at a time so plugins cannot pass unbounded recursion to the schema.
export function prepareProgram(raw: unknown, permissions?: ReadonlySet<DataPermission>) {
  const requireAccess = (op: DataPermission) => {
    if (permissions && !permissions.has(op)) throw new DomainError('PLUGIN_ACCESS_DENIED')
  }
  requireAccess('commands.write')
  requireAccess('messages.read')
  requireAccess('variables.read')
  let writes = false
  let remaining = 32
  function visit(source: unknown, depth: number, breakable: boolean): Program {
    if (!Array.isArray(source) || !source.length || depth > 8 || source.length > remaining) invalid()
    remaining -= source.length
    return source.map((value, index) => {
      const parsed = step.safeParse(value)
      if (!parsed.success) invalid()
      const item = parsed.data
      if ('body' in item) {
        const code = visit(item.body, depth + 1, breakable || item.type !== 'branch')
        if (item.type === 'branch')
          return { ...item, body: code, otherwise: item.otherwise && visit(item.otherwise, depth + 1, breakable) }
        return { ...item, body: code }
      }
      if (item.type === 'break' && !breakable) invalid()
      if (
        item.type === 'calculate' &&
        (item.operator === 'divide' || item.operator === 'modulo') &&
        item.values.length !== 2
      )
        invalid()
      if (item.type === 'inject' || item.type === 'clearPrompts' || item.type === 'listPrompts') {
        requireAccess('prompt.inject')
        if (item.type !== 'listPrompts') writes = true
      }
      if (item.type === 'generate' || item.type === 'draft') {
        if (writes || depth || index !== source.length - 1) invalid()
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

      return item
    })
  }
  const plan = visit(raw, 0, false)
  return { plan, writes }
}
