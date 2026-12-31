import {
  type PublicScope,
  publicScopes,
  readPath,
  type VariableDocument,
  variableName,
} from '../../shared/variables.ts'
import { DomainError } from '../i18n/index.ts'

import { parseCollection, type ReadKind, readDocument, readOperation } from '../macros/reads.ts'

export { isSharedRead, readKey, readOperation, resolveShorthand } from '../macros/reads.ts'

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
      return readDocument(data, kind, name, path)
    },
    snapshot: () => ({ inheritWorld, scopes: new Map(publicScopes.map((scope) => [scope, load(scope)])) }),
  }
}

export function addValue(current: string | undefined, value: string | number) {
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
