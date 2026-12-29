import {
  type PublicScope,
  publicScopes,
  readPath,
  type VariableDocument,
  variableName,
} from '../../shared/variables.ts'
import { DomainError } from '../i18n/index.ts'

export const scopeMacros = new Map<string, (typeof publicScopes)[number]>(
  publicScopes.map((scope) => [`get${scope}var`, scope]),
)
export function readScope(inheritWorld: boolean, load: (scope: PublicScope) => VariableDocument['values']) {
  const resolve = (name: string, args: readonly string[]) => {
    const inherit = name === 'getvar' && inheritWorld
    const scope = inherit ? 'world' : scopeMacros.get(name)
    if (!scope || !variableName.safeParse(args[0]).success) return
    const data = load(scope)
    if (inherit && !Object.hasOwn(data, args[0]!)) return
    return readPath(data, args)
  }
  return Object.assign(resolve, {
    snapshot: () => ({ inheritWorld, scopes: new Map(publicScopes.map((scope) => [scope, load(scope)])) }),
  })
}
const sharedReads = new Set([
  'getvar',
  'hasvar',
  'varexists',
  'getvarkey',
  'getvarindex',
  'getpath',
  ...scopeMacros.keys(),
])
export function isSharedRead(name: string) {
  return sharedReads.has(name)
}

type Resolve = (
  name: string,
  args: readonly string[],
  block: string | undefined,
  writable: boolean,
) => string | undefined

// Parse operators from source only. Evaluate the right operand lazily and treat its value as literal text.
const shorthand =
  /^\.\s*([\p{L}\p{N}_][\p{L}\p{N}_.-]{0,63}?)(?:\s*(\+\+|--|[+-]=|\|\|=?|\?\?=?|[=!]=|[<>]=?|=)(?!=)\s*([\s\S]*))?$/u

export function resolveShorthand(
  source: string,
  resolve: Resolve,
  block: string | undefined,
  writable: boolean,
  render: (rhs: string) => string | undefined,
): string | undefined {
  const parts = shorthand.exec(source)
  if (!parts) return
  const [, name, op, raw = ''] = parts
  const read = (macro = 'getvar') => resolve(macro, [name!], block, false)
  const write = (macro: string, value?: string) =>
    resolve(macro, value === undefined ? [name!] : [name!, value], block, true)

  if (!op) return read()
  const comparison = ['==', '!=', '>', '>=', '<', '<='].includes(op)
  const assign = !comparison && op !== '||' && op !== '??'
  if (assign && (!writable || !block)) return
  if (op === '++' || op === '--') return raw ? undefined : write(op === '++' ? 'incvar' : 'decvar')
  const current = assign && op !== '||=' && op !== '??=' ? '' : read()
  if (current === undefined) return
  if (op.startsWith('||') && current && !/^(0|off|false)$/i.test(current.trim())) return current
  if (op.startsWith('??') && read('hasvar') === 'true') return current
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
