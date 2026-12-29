import {
  type PublicScope,
  publicScopes,
  readPath,
  type VariableDocument,
  variableName,
} from '../../shared/variables.ts'
import { DomainError } from '../i18n/index.ts'

// 聊天、预设和正则校验共享读操作的参数规则。作用域只决定去哪里读取，不会授予写权限。
type ReadKind = 'value' | 'has' | 'key' | 'path' | 'document'
const reads = new Map<string, { kind: ReadKind; scope?: PublicScope }>([
  ['getvar', { kind: 'value' }],
  ['hasvar', { kind: 'has' }],
  ['varexists', { kind: 'has' }],
  ['getvarkey', { kind: 'key' }],
  ['getvarindex', { kind: 'key' }],
  ['getpath', { kind: 'path' }],
  ['hasglobalvar', { kind: 'has', scope: 'global' }],
  ['globalvarexists', { kind: 'has', scope: 'global' }],
  ['getglobalvarkey', { kind: 'key', scope: 'global' }],
  ['getglobalvarindex', { kind: 'key', scope: 'global' }],
])
for (const scope of publicScopes) reads.set(`get${scope}var`, { kind: 'document', scope })

export function isSharedRead(name: string) {
  return reads.has(name)
}
export function readOperation(name: string, count: number) {
  const macro = reads.get(name)
  if (!macro) return
  switch (macro.kind) {
    case 'document':
      return count >= 1 ? macro : undefined
    case 'path':
      return count >= 2 ? macro : undefined
    case 'key':
      return count === 2 ? macro : undefined
    default:
      return count === 1 ? macro : undefined
  }
}

export function validRead(name: string, args: readonly string[]) {
  return !!readOperation(name, args.length) && variableName.safeParse(args[0]).success
}

export function readScope(inheritWorld: boolean, load: (scope: PublicScope) => VariableDocument['values']) {
  return {
    inherited(name: string) {
      if (!inheritWorld) return
      const values = load('world')
      return Object.hasOwn(values, name) ? readPath(values, [name]) : undefined
    },
    document(scope: PublicScope, kind: ReadKind, name: string, path: readonly string[]) {
      const data = load(scope)
      const exists = Object.hasOwn(data, name)
      if (kind === 'has') return String(exists)
      if (!exists) return ''
      const value = data[name]
      if (kind === 'key' && typeof value === 'string') return readKey(value, path[0]!)
      return readPath(value, path)
    },
    snapshot: () => ({ inheritWorld, scopes: new Map(publicScopes.map((scope) => [scope, load(scope)])) }),
  }
}

type Resolve = (
  name: string,
  args: readonly string[],
  block: string | undefined,
  writable: boolean,
) => string | undefined

// Parse operators from source only. Evaluate the right operand lazily and treat its value as literal text.
const shorthand =
  /^([.$])\s*([\p{L}\p{N}_][\p{L}\p{N}_.-]{0,63}?)(?:\s*(\+\+|--|[+-]=|\|\|=?|\?\?=?|[=!]=|[<>]=?|=)(?!=)\s*([\s\S]*))?$/u

export function resolveShorthand(
  source: string,
  resolve: Resolve,
  block: string | undefined,
  writable: boolean,
  render: (rhs: string) => string | undefined,
): string | undefined {
  const parts = shorthand.exec(source)
  if (!parts) return
  const [, scope, name, op, raw = ''] = parts
  const global = scope === '$'
  const read = (macro = global ? 'getglobalvar' : 'getvar') => resolve(macro, [name!], block, false)
  const write = (macro: string, value?: string) =>
    resolve(macro, value === undefined ? [name!] : [name!, value], block, true)

  if (!op) return read()
  const comparison = ['==', '!=', '>', '>=', '<', '<='].includes(op)
  const assign = !comparison && op !== '||' && op !== '??'
  if (assign && (global || !writable || !block)) return
  if (op === '++' || op === '--') return raw ? undefined : write(op === '++' ? 'incvar' : 'decvar')
  const current = assign && op !== '||=' && op !== '??=' ? '' : read()
  if (current === undefined) return
  if (op.startsWith('||') && current && !/^(0|off|false)$/i.test(current.trim())) return current
  if (op.startsWith('??') && read(global ? 'hasglobalvar' : 'hasvar') === 'true') return current
  const rhs = render(raw)?.trim()
  if (rhs === undefined) return
  switch (op) {
    case '=':
      return write('setvar', rhs)
    case '+=':
      return write('addvar', rhs)
    case '-=':
      if (!Number.isFinite(Number(rhs))) return
      return write('addvar', String(-Number(rhs)))
    case '||':
    case '??':
      return rhs
    case '||=':
    case '??=':
      return write('setvar', rhs) === undefined ? undefined : rhs
    case '==':
      return String(current === rhs)
    case '!=':
      return String(current !== rhs)
    case '>':
      return String(Number(current) > Number(rhs))
    case '>=':
      return String(Number(current) >= Number(rhs))
    case '<':
      return String(Number(current) < Number(rhs))
    case '<=':
      return String(Number(current) <= Number(rhs))
  }
}

export function addValue(current: string | undefined, value: string) {
  const before = current ?? ''
  if (before.trimStart().startsWith('[')) {
    const array = parseCollection(before)
    if (Array.isArray(array)) return JSON.stringify([...array, value])
  }
  const a = Number(before)
  const b = Number(value)
  if (Number.isNaN(a) || Number.isNaN(b)) return before + value
  if (!Number.isFinite(a + b)) throw new DomainError('INVALID_VARIABLE')
  return String(a + b)
}

function parseCollection(source: string): Record<string, unknown> | unknown[] | undefined {
  try {
    const data: unknown = JSON.parse(source)
    if (data && typeof data === 'object') return data as Record<string, unknown> | unknown[]
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
  }
}

export function readKey(source: string | undefined, key: string, tail: readonly string[] = []) {
  if (source === undefined) return ''
  const data = parseCollection(source)
  if (!data) return
  return readPath(data, [key, ...tail])
}

export function setKey(source: string | undefined, key: string, value: string) {
  const numeric = /^(0|[1-9]\d*)$/.test(key)
  const data = source === undefined ? (numeric ? [] : Object.create(null)) : parseCollection(source)
  if (!data || !key || ['__proto__', 'constructor', 'prototype'].includes(key))
    throw new DomainError('INVALID_VARIABLE')
  if (Array.isArray(data)) {
    // Bound array indexes before serialization to avoid allocating long runs of null padding.
    if (!numeric || Number(key) > 4000) throw new DomainError('INVALID_VARIABLE')
    data[Number(key)] = value
  } else data[key] = value
  return JSON.stringify(data)
}
