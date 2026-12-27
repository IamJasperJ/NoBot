import { z } from 'zod'
export const variableName = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[\p{L}\p{N}_.-]+$/u)
  .refine((name) => !['__proto__', 'prototype', 'constructor'].includes(name))
export const publicScopes = ['global', 'world', 'preset', 'message'] as const
export type PublicScope = (typeof publicScopes)[number]
export type JsonValue = string | boolean | number | null | JsonValue[] | { [key: string]: JsonValue }

// Bound the traversal before serializing an uploaded value. Reject non-finite JSON numbers.
export function isJsonValue(value: unknown, depth = 0): value is JsonValue {
  if (depth > 24) return false
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return true
  if (typeof value === 'number') return Number.isFinite(value)
  if (typeof value !== 'object') return false
  if (Array.isArray(value)) return value.every((v) => isJsonValue(v, depth + 1))
  return Object.entries(value).every(
    ([k, v]) => !['__proto__', 'prototype', 'constructor'].includes(k) && isJsonValue(v, depth + 1),
  )
}
export const jsonValue = z.custom<JsonValue>((v) => isJsonValue(v) && JSON.stringify(v).length <= 4000)
export const documentPatch = z.union([
  z.strictObject({ name: variableName, value: jsonValue }),
  z.strictObject({ name: variableName, remove: z.literal(true) }),
])
export type DocumentPatch = z.infer<typeof documentPatch>
export type VariableDocument = { token: string; values: Record<string, JsonValue> }
export function readPath(data: unknown, keys: readonly string[]): string {
  let value = data
  for (const k of keys) {
    if (!value || typeof value !== 'object' || !Object.hasOwn(value, k)) return ''
    value = Reflect.get(value, k)
  }
  return typeof value === 'string' ? value : (JSON.stringify(value) ?? '')
}
