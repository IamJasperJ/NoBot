import { z } from 'zod'

export const pluginId = z
  .string()
  .regex(/^[a-z][a-z0-9_-]*(?:\.[a-z][a-z0-9_-]*)*$/)
  .max(80)
const key = z
  .string()
  .regex(/^[a-z][a-zA-Z0-9_]{0,63}$/)
  .refine((name) => !Object.hasOwn(Object.prototype, name) && name !== 'prototype')
const text = z.string().trim().min(1).max(100)
const field = { key, label: text, description: z.string().max(500).optional() }
const number = z.number().finite()
const option = z.string().min(1).max(120)
const setting = z.discriminatedUnion('type', [
  z.strictObject({ ...field, type: z.literal('boolean'), default: z.boolean() }),
  z.strictObject({ ...field, type: z.literal('text'), default: z.string().max(4000) }),
  z.strictObject({
    ...field,
    type: z.literal('number'),
    default: number,
    min: number.optional(),
    max: number.optional(),
  }),
  z.strictObject({ ...field, type: z.literal('select'), default: option, options: z.array(option).min(1).max(100) }),
])
export type PluginSetting = z.infer<typeof setting>
export const pluginValues = z.record(key, z.union([z.boolean(), number, z.string().max(4000)]))
export type PluginValues = z.infer<typeof pluginValues>

function valid(f: PluginSetting, value: unknown) {
  switch (f.type) {
    case 'boolean':
      return typeof value === 'boolean'
    case 'text':
      return typeof value === 'string' && value.length <= 4000
    case 'number':
      return (
        typeof value === 'number' &&
        Number.isFinite(value) &&
        value >= (f.min ?? -Infinity) &&
        value <= (f.max ?? Infinity)
      )
    case 'select':
      return typeof value === 'string' && f.options.includes(value)
  }
}

const menuAction = z.strictObject({ id: pluginId, label: text, placement: z.enum(['chat', 'message']) })
export type PluginAction = z.infer<typeof menuAction>
export const pluginManifest = z
  .strictObject({
    apiVersion: z.literal(1),
    id: pluginId,
    name: text,
    version: z.string().trim().min(1).max(64),
    description: z.string().max(1000).default(''),
    actions: z.array(menuAction).max(64).default([]),
    settings: z.array(setting).max(100).default([]),
  })
  .refine(
    ({ settings, actions }) =>
      new Set(actions.map((a) => a.id)).size === actions.length &&
      new Set(settings.map((f) => f.key)).size === settings.length &&
      settings.every(
        (f) => valid(f, f.default) && (f.type !== 'select' || new Set(f.options).size === f.options.length),
      ),
  )
export type PluginManifest = z.infer<typeof pluginManifest>
export const pluginChange = z.strictObject({
  revision: z.number().int().nonnegative(),
  enabled: z.boolean(),
  values: pluginValues,
})
export type PluginChange = z.infer<typeof pluginChange>
export type PluginView = PluginManifest & PluginChange & { active: boolean; error?: string }

// Apply the same constraints to saved and submitted settings. New versions may add fields with defaults.
export function resolveValues(fields: PluginSetting[], values: PluginValues): PluginValues | undefined {
  const result: PluginValues = {}
  if (Object.keys(values).some((name) => !fields.some((f) => f.key === name))) return
  for (const f of fields) {
    const value = values[f.key] ?? f.default
    if (!valid(f, value)) return
    result[f.key] = value
  }
  return result
}
