import { z } from 'zod'
import type { PluginAction, PluginSetting, ResourceRequest } from './plugins.ts'
export const key = z
  .string()
  .regex(/^[a-z][a-zA-Z0-9_]{0,63}$/)
  .refine((name) => !Object.hasOwn(Object.prototype, name) && name !== 'prototype')
export const text = z.string().trim().min(1).max(100)
export const pluginValues = z.record(key, z.union([z.boolean(), z.number().finite(), z.string().max(4000)]))
export type PluginValues = z.infer<typeof pluginValues>

export function mutatesDocument(request: ResourceRequest) {
  return request.op === 'write' || request.op === 'rename' || request.op === 'remove'
}

// A document reference belongs to the saved configuration, not the picker draft.
// Account for case-insensitive filesystems when protecting a referenced name.
export function referencesDocument(saved: PluginValues[string] | undefined, name: string) {
  return typeof saved === 'string' && saved.trim().toLowerCase() === name.trim().toLowerCase()
}

type SelectField = Extract<PluginSetting, { type: 'select' }>
type When = NonNullable<PluginSetting['when']>

export function matchesConditions(when: When, values: PluginValues, fields?: readonly PluginSetting[]) {
  return Object.entries(when).every(([key, expected]) => {
    const field = values[key] === undefined ? fields?.find((f) => f.key === key) : undefined
    const value = values[key] ?? (field?.type !== 'secret' ? field?.default : undefined)
    return Array.isArray(expected) ? expected.some((v) => v === value) : expected === value
  })
}

// Ordered rules select a subset without changing a saved or partially edited value.
export function fieldOptions(field: SelectField, values: PluginValues) {
  return field.optionRules?.find((rule) => matchesConditions(rule.when, values))?.options ?? field.options
}

function issue(f: PluginSetting, value: unknown, values?: PluginValues) {
  switch (f.type) {
    case 'boolean':
      if (typeof value !== 'boolean') return '字段值无效。'
      return
    case 'text':
      if (typeof value !== 'string' || value.length > 4000) return '字段值无效。'
      if (f.nonBlank && !value.trim()) return '内容不能只包含空白字符。'
      return
    case 'number':
      if (
        typeof value !== 'number' ||
        !Number.isFinite(value) ||
        value < (f.min ?? -Infinity) ||
        value > (f.max ?? Infinity)
      )
        return '请输入范围内的有效数值。'
      if (f.integer && !Number.isInteger(value)) return '请输入整数。'
      return
    case 'select':
      if (typeof value !== 'string' || !f.options.includes(value)) return '字段值无效。'
      if (values && !fieldOptions(f, values).includes(value)) return '当前选项与其他设置不兼容，请重新选择。'
      return
    case 'secret':
      return '字段值无效。'
  }
}

// Standalone values in a partial profile may not include all option dependencies.
export function valid(field: PluginSetting, value: unknown) {
  return issue(field, value) === undefined
}

export function fieldError(field: PluginSetting, values: PluginValues) {
  if (field.type === 'secret') return
  return issue(field, values[field.key] ?? field.default, values)
}

export function invalidFields(fields: readonly PluginSetting[], values: PluginValues) {
  return fields.filter((field) => fieldError(field, values) !== undefined)
}

export function validOptionRules(field: SelectField, settings: PluginSetting[]) {
  return (
    field.optionRules?.every(
      ({ when, options }) =>
        Object.keys(when).length > 0 &&
        new Set(options).size === options.length &&
        options.every((option) => field.options.includes(option)) &&
        Object.entries(when).every(([key, expected]) => {
          const dep = settings.find((f) => f.key === key)
          return (
            dep && key !== field.key && (Array.isArray(expected) ? expected : [expected]).every((v) => valid(dep, v))
          )
        }),
    ) ?? true
  )
}

export function protectedFields(settings: PluginSetting[], actions: PluginAction[]) {
  const keys = new Set<string>()
  for (const f of settings)
    if (f.type === 'secret') {
      keys.add(f.key)
      if (f.urlKey) keys.add(f.urlKey)
    }
  for (const { input } of actions) {
    if (input?.avatarSetting) keys.add(input.avatarSetting)
    for (const k of Object.keys(input?.intercept ?? {})) keys.add(k)
  }
  return keys
}
const keys = z
  .array(key)
  .min(1)
  .max(100)
  .refine((v) => new Set(v).size === v.length)
export const profileSet = z.strictObject({ label: text, keys })
export const discovery = z
  .array(z.strictObject({ id: key, keys, inputs: keys.optional() }))
  .min(1)
  .max(32)
export const fileOptions = z.strictObject({ label: text, extension: z.string().regex(/^\.[a-zA-Z0-9]{1,12}$/) })
const button = { label: text, icon: z.enum(['reset', 'swap', 'refresh', 'copy', 'dice', 'apply']).optional() }
const action = z.discriminatedUnion('operation', [
  z.strictObject({ ...button, operation: z.literal('reset') }),
  z.strictObject({ ...button, operation: z.literal('copy') }),
  z.strictObject({ ...button, operation: z.literal('swap'), with: key }),
  z.strictObject({ ...button, operation: z.literal('patch'), values: pluginValues }),
  z.strictObject({ ...button, operation: z.literal('refresh'), group: key.optional() }),
])
const range = z
  .strictObject({ min: z.number(), max: z.number(), step: z.number().positive() })
  .refine((r) => r.max > r.min && r.step <= r.max - r.min)
const input = z.strictObject({
  field: key,
  span: z.union([z.literal(1), z.literal(2)]).optional(),
  control: z.enum(['slider', 'combobox']).optional(),
  range: range.optional(),
  source: key.optional(),
  help: z.enum(['inline', 'collapsed']).optional(),
  actions: z.array(action).max(6).optional(),
})
const choice = z.strictObject({
  id: key.optional(),
  type: z.literal('choice'),
  label: text,
  control: z.enum(['select', 'segmented']),
  options: z
    .array(z.strictObject({ label: text, values: pluginValues }))
    .min(2)
    .max(100),
})
const row = z.strictObject({ type: z.literal('row'), items: z.array(input).min(1).max(8) })
const section = z.strictObject({
  id: key,
  label: text,
  collapsible: z.boolean().optional(),
  defaultOpen: z.boolean().optional(),
  presentation: z.enum(['auto', 'fields', 'templates']).optional(),
  summary: z.union([keys, z.strictObject({ choice: key })]).optional(),
  items: z
    .array(z.union([input, row, choice, z.strictObject({ type: z.literal('profiles') })]))
    .min(1)
    .max(128),
})
export const settingsUI = z.strictObject({ sections: z.array(section).min(1).max(40) })
export type FieldUI = z.infer<typeof input>
export type ChoiceUI = z.infer<typeof choice>
export type SectionUI = z.infer<typeof section>
export type FieldAction = z.infer<typeof action>
export const profileData = z.strictObject({ name: z.string().trim().min(1).max(80), values: pluginValues })
const identity = { id: z.string().uuid(), revision: z.number().int().positive() }
export const savedProfile = profileData.extend(identity)
export const profileSummary = savedProfile.omit({ values: true })
export type ProfileSummary = z.infer<typeof profileSummary>
export type SavedProfile = z.infer<typeof savedProfile>
export const profileWrite = z.discriminatedUnion('op', [
  profileData.extend({ op: z.literal('create') }),
  savedProfile.extend({ op: z.literal('update') }),
  z.strictObject({ ...identity, op: z.literal('remove') }),
])
export type ProfileWrite = z.infer<typeof profileWrite>
export function matchesProfile(settings: PluginSetting[], allowed: string[], values: PluginValues) {
  return (
    Object.keys(values).length === allowed.length &&
    allowed.every((k) => {
      const f = settings.find((x) => x.key === k)
      return f && f.type !== 'secret' && Object.hasOwn(values, k) && !fieldError(f, values)
    })
  )
}

type Owner = {
  settings: PluginSetting[]
  actions: PluginAction[]
  settingsUI?: z.infer<typeof settingsUI>
  resources?: {
    document?: string
    file?: z.infer<typeof fileOptions>
    discover?: string
    discovery?: z.infer<typeof discovery>
    profiles?: z.infer<typeof profileSet> & { field: string }
    profileSet?: z.infer<typeof profileSet>
  }
}
export function templateSection(group: SectionUI, fields: ReadonlyMap<string, PluginSetting>) {
  return (
    group.presentation !== 'fields' &&
    group.items.every((item) => {
      if (!('field' in item)) return false
      const f = fields.get(item.field)
      return f?.type === 'text' && f.template && !f.byCharacter
    })
  )
}

export function validForm({ settings, actions, settingsUI: ui, resources: r }: Owner) {
  const fields = new Map(settings.map((f) => [f.key, f]))
  const restricted = protectedFields(settings, actions)
  const ordinary = (k: string) => fields.has(k) && !restricted.has(k)
  const groups = new Set<string>()
  const sources = new Set<string>()
  if ((r?.file && !r.document) || (r?.profiles && r.profileSet)) return false
  if (
    r?.profiles &&
    (!ordinary(r.profiles.field) || fields.get(r.profiles.field)?.type !== 'text' || !r.profiles.keys.every(ordinary))
  )
    return false
  if (r?.document && !ordinary(r.document)) return false
  if (r?.profileSet && !r.profileSet.keys.every(ordinary)) return false
  for (const g of r?.discovery ?? []) {
    if (!r?.discover || groups.has(g.id) || g.inputs?.some((k) => !ordinary(k))) return false
    groups.add(g.id)
    for (const k of g.keys) {
      if (sources.has(k)) return false
      sources.add(k)
    }
  }
  const seen = new Set<string>()
  const accept = (item: FieldUI) => {
    const { field: k, range, control } = item
    const f = fields.get(k)
    if (!f || seen.has(k)) return false
    seen.add(k)
    if (
      (control === 'slider') !== !!range ||
      (range && (f.type !== 'number' || range.min < (f.min ?? -Infinity) || range.max > (f.max ?? Infinity)))
    )
      return false
    if (item.source && control !== 'combobox') return false
    if (
      control === 'combobox' &&
      (f.type !== 'text' ||
        f.multiline ||
        f.byCharacter ||
        !ordinary(k) ||
        !r?.discover ||
        (sources.size && !sources.has(item.source ?? k)))
    )
      return false
    for (const a of item.actions ?? []) {
      if (a.operation === 'refresh') {
        if (f.type === 'secret' || !r?.discover || (a.group && !groups.has(a.group))) return false
        continue
      }
      if (!ordinary(k)) return false
      if (a.operation === 'swap' && (!ordinary(a.with) || a.with === k || fields.get(a.with)?.type !== f.type))
        return false
      if (
        a.operation === 'patch' &&
        (!Object.keys(a.values).length ||
          !Object.entries(a.values).every(([name, value]) => ordinary(name) && valid(fields.get(name)!, value)))
      )
        return false
    }
    return true
  }
  const ids = new Set<string>()
  let placedProfiles = false
  for (const group of ui?.sections ?? []) {
    if (ids.has(group.id) || (Array.isArray(group.summary) && group.summary.some((k) => !ordinary(k)))) return false
    if (group.presentation === 'templates' && !templateSection(group, fields)) return false
    const choices = new Set<string>()
    ids.add(group.id)
    for (const item of group.items) {
      if ('field' in item) {
        if (!accept(item)) return false
      } else if (item.type === 'row') {
        if (!item.items.every(accept)) return false
      } else if (item.type === 'profiles') {
        if (placedProfiles || (!r?.profileSet && !r?.profiles)) return false
        placedProfiles = true
      } else {
        if (item.id) {
          if (choices.has(item.id)) return false
          choices.add(item.id)
        }
        const names = Object.keys(item.options[0]?.values ?? {})
        if (
          !names.length ||
          !names.every(
            (k) =>
              fields.has(k) &&
              fields.get(k)?.type !== 'secret' &&
              !settings.some((f) => f.type === 'secret' && f.urlKey === k),
          )
        )
          return false
        if (names.some((k) => restricted.has(k)) && !names.every((k) => fields.get(k)?.type === 'boolean')) return false
        if (
          !item.options.every((o) => matchesProfile(settings, names, o.values)) ||
          new Set(item.options.map((o) => JSON.stringify(names.map((k) => o.values[k])))).size !== item.options.length
        )
          return false
      }
    }
    if (group.summary && !Array.isArray(group.summary) && !choices.has(group.summary.choice)) return false
  }
  return !(placedProfiles && r?.profiles && seen.has(r.profiles.field))
}
