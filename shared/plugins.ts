import { z } from 'zod'
import { messageImages } from './images.ts'

export const pluginId = z
  .string()
  .regex(/^[a-z][a-z0-9_-]*(?:\.[a-z][a-z0-9_-]*)*$/)
  .max(80)
const key = z
  .string()
  .regex(/^[a-z][a-zA-Z0-9_]{0,63}$/)
  .refine((name) => !Object.hasOwn(Object.prototype, name) && name !== 'prototype')
const text = z.string().trim().min(1).max(100)
const condition = z.union([
  z.string().max(120),
  z.boolean(),
  z
    .array(z.union([z.string().max(120), z.boolean()]))
    .min(1)
    .max(20),
])
const field = {
  key,
  label: text,
  description: z.string().max(500).optional(),
  section: text.optional(),
  collapsed: z.boolean().optional(),
  when: z.record(key, condition).optional(),
}
const number = z.number().finite()
const option = z.string().min(1).max(120)
const setting = z.discriminatedUnion('type', [
  z.strictObject({ ...field, type: z.literal('boolean'), default: z.boolean() }),
  z.strictObject({
    ...field,
    type: z.literal('text'),
    default: z.string().max(4000),
    multiline: z.boolean().optional(),
    placeholder: z.string().max(200).optional(),
  }),
  z.strictObject({
    ...field,
    type: z.literal('secret'),
    placeholder: z.string().max(200).optional(),
    urlKey: key.optional(),
    allowHttp: z.boolean().optional(),
  }),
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
    case 'secret':
      return false
  }
}

export const maxActionInput = 40000
export const actionInput = z
  .string()
  .max(maxActionInput)
  .refine((value) => !!value.trim())
const actionText = z
  .string()
  .max(80000)
  .refine((value) => !!value.trim())
export const actionResult = z.union([
  z.strictObject({ text: actionText }),
  z.strictObject({ images: messageImages, text: actionText.optional() }),
])
export type PluginActionResult = z.infer<typeof actionResult>

export const inputSource = z.enum(['last', 'raw', 'portrait', 'scene', 'character', 'persona', 'background', 'recent'])
export type InputSource = z.infer<typeof inputSource>
export const actionOptions = z.strictObject({
  actor: z.string().uuid().optional(),
  avatars: z.boolean().optional(),
  source: inputSource.optional(),
  overrides: pluginValues.optional(),
})
export type ActionOptions = z.infer<typeof actionOptions>
const documentName = z.string().min(1).max(240)
const version = z.string().min(1).max(128)
const documentText = z.string().max(8 * 1024 * 1024)
export const resourceRequest = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('list') }),
  z.strictObject({ op: z.literal('read'), name: documentName }),
  z.strictObject({ op: z.literal('write'), name: documentName, text: documentText, version: version.optional() }),
  z.strictObject({ op: z.literal('remove'), name: documentName, version }),
  z.strictObject({ op: z.literal('rename'), previous: documentName, name: documentName, version }),
  z.strictObject({ op: z.literal('discover') }),
  z.strictObject({ op: z.literal('inspect'), values: pluginValues.optional() }),
])
export type ResourceRequest = z.infer<typeof resourceRequest>
export const resourceResult = z.strictObject({
  names: z.array(documentName).max(10000).optional(),
  text: documentText.optional(),
  version: version.optional(),
  message: z.string().max(2000).optional(),
  error: z.string().max(2000).optional(),
  choices: z.record(key, z.array(z.string().max(1000)).max(20000)).optional(),
})
export type ResourceResult = z.infer<typeof resourceResult>

const menuAction = z.strictObject({
  id: pluginId,
  label: text,
  placement: z.enum(['chat', 'message']),
  command: pluginId.optional(),
  input: z
    .strictObject({
      label: text,
      description: z.string().max(500).optional(),
      submit: text.optional(),
      sources: z.array(inputSource).max(inputSource.options.length).optional(),
      prefixes: z.partialRecord(inputSource, text).optional(),
      rewrite: z.string().trim().min(1).max(4000).optional(),
      rewriteField: key.optional(),
      avatars: z.boolean().optional(),
      images: z.boolean().optional(),
      overrides: z.array(key).max(30).optional(),
    })
    .optional(),
  timeoutMs: z.number().int().min(1).max(600_000).optional(),
})
export type PluginAction = z.infer<typeof menuAction>
export const pluginManifest = z
  .strictObject({
    apiVersion: z.literal(1),
    id: pluginId,
    name: text,
    version: z.string().trim().min(1).max(64),
    assets: z
      .array(
        z
          .string()
          .max(120)
          .regex(/^[a-zA-Z0-9_-][a-zA-Z0-9._-]*\.(?:js|html|css)$/),
      )
      .max(32)
      .optional(),
    description: z.string().max(1000).default(''),
    resources: z
      .strictObject({
        document: key.optional(),
        ownerFiles: key.optional(),
        discover: text.optional(),
        inspect: text.optional(),
        hint: z.string().max(2000).optional(),
        profiles: z.strictObject({ field: key, label: text, keys: z.array(key).min(1).max(20) }).optional(),
      })
      .optional(),
    actions: z.array(menuAction).max(64).default([]),
    settings: z.array(setting).max(100).default([]),
  })
  .refine(
    ({ settings, actions, resources }) =>
      (!resources?.document || settings.some((f) => f.key === resources.document && f.type === 'text')) &&
      new Set(actions.map((a) => a.id)).size === actions.length &&
      actions.every(
        (a) =>
          (a.input?.overrides?.every((k) =>
            settings.some((f) => f.key === k && (f.type === 'text' || f.type === 'number' || f.type === 'select')),
          ) ??
            true) &&
          (!a.input?.rewriteField || settings.some((f) => f.key === a.input?.rewriteField && f.type === 'text')),
      ) &&
      new Set(settings.map((f) => f.key)).size === settings.length &&
      settings.every(
        (f) =>
          (f.type === 'secret'
            ? !f.urlKey || settings.some((s) => s.key === f.urlKey && s.type === 'text')
            : valid(f, f.default)) &&
          (f.type !== 'select' || new Set(f.options).size === f.options.length) &&
          Object.keys(f.when ?? {}).every(
            (dep) => dep !== f.key && settings.some((s) => s.key === dep && s.type !== 'secret'),
          ),
      ),
  )
export type PluginManifest = z.infer<typeof pluginManifest>
export const pluginChange = z.strictObject({
  revision: z.number().int().nonnegative(),
  enabled: z.boolean(),
  values: pluginValues,
})
export type PluginChange = z.infer<typeof pluginChange>
export const pluginUpdate = pluginChange.extend({
  secrets: z.record(key, z.string().max(10000).nullable()).optional(),
})
export type PluginUpdate = z.infer<typeof pluginUpdate>
export const frontendEvents = [
  'page.changed',
  'page.visibility',
  'panel.changed',
  'editor.focus',
  'editor.blur',
  'editor.input',
  'editor.selection',
  'editor.submit',
  'message.rendered',
  'branch.changed',
  'generation.busy',
] as const
export type FrontendEvent = (typeof frontendEvents)[number]
export const dataPermissions = [
  'messages.read',
  'messages.write',
  'variables.read',
  'variables.write',
  'preset.read',
  'preset.write',
  'regex.read',
  'regex.write',
  'books.read',
  'books.write',
  'storage.read',
  'storage.write',
] as const
export type DataPermission = (typeof dataPermissions)[number]
export const panelCall = z.strictObject({
  revision: z.number().int().nonnegative(),
  op: z.enum(dataPermissions),
  args: z.unknown(),
})
export const panelAccess = z
  .array(z.enum(dataPermissions))
  .max(dataPermissions.length)
  .refine((list) => new Set(list).size === list.length)
export const pluginPanel = z
  .strictObject({
    title: text,
    html: z
      .string()
      .min(1)
      .max(512 * 1024),
    fields: z
      .array(key)
      .max(100)
      .refine((keys) => new Set(keys).size === keys.length)
      .default([]),
    filters: z
      .array(z.enum(['dialogue', 'display']))
      .max(2)
      .optional(),
    permissions: panelAccess.optional(),
    start: z.literal('preset').optional(),
    events: z.array(z.enum(frontendEvents)).max(frontendEvents.length).optional(),
  })
  .refine((p) => !p.start || p.permissions?.includes('preset.read'))
  .refine((p) => !!p.html.trim() && (!p.filters?.length || p.permissions?.includes('messages.read')))
export type PluginPanel = z.infer<typeof pluginPanel>
export type PluginView = PluginManifest &
  PluginChange & {
    active: boolean
    error?: string
    secrets?: string[]
    panel?: Omit<PluginPanel, 'html'> & { direct?: boolean }
  }

export function visibleSetting(field: PluginSetting, values: PluginValues, fields: PluginSetting[]) {
  if (!field.when) return true
  for (const [dep, expected] of Object.entries(field.when)) {
    const target = fields.find((f) => f.key === dep)
    const current = values[dep] ?? (target && target.type !== 'secret' ? target.default : undefined)
    if (Array.isArray(expected) ? !expected.some((v) => v === current) : current !== expected) return false
  }
  return true
}

// Apply the same constraints to saved and submitted settings. New versions may add fields with defaults.
export function resolveValues(fields: PluginSetting[], values: PluginValues): PluginValues | undefined {
  const result: PluginValues = {}
  if (Object.keys(values).some((name) => !fields.some((f) => f.key === name && f.type !== 'secret'))) return
  for (const f of fields) {
    if (f.type === 'secret') continue
    const value = values[f.key] ?? f.default
    if (!valid(f, value)) return
    result[f.key] = value
  }
  return result
}
