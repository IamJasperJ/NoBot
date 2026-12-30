import { readPath } from '../../shared/value-path.ts'
import type { PublicScope, VariableDocument } from '../../shared/variables.ts'

// Share argument validation across chat, presets and regex. Scope never grants write access.
export type ReadKind = 'value' | 'has' | 'key' | 'path' | 'document'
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
  ['getglobalvar', { kind: 'document', scope: 'global' }],
  ['getworldvar', { kind: 'document', scope: 'world' }],
  ['getmessagevar', { kind: 'document', scope: 'message' }],
  ['getpresetvar', { kind: 'document', scope: 'preset' }],
])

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

export function parseCollection(source: string): Record<string, unknown> | unknown[] | undefined {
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

export function readDocument(data: VariableDocument['values'], kind: ReadKind, name: string, path: readonly string[]) {
  const exists = Object.hasOwn(data, name)
  if (kind === 'has') return String(exists)
  if (!exists) return ''
  const value = data[name]
  if ((kind === 'key' || kind === 'path') && typeof value === 'string') return readKey(value, path[0]!, path.slice(1))
  return readPath(value, path)
}
