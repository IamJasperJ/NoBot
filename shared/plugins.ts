import { z } from 'zod'
import {
  discovery,
  fileOptions,
  invalidFields,
  key,
  matchesConditions,
  type PluginValues,
  pluginValues,
  profileSet,
  protectedFields,
  settingsUI,
  text,
  validForm,
  validOptionRules,
} from './plugin-form.ts'

export { type PluginValues, pluginValues }

import { messageImages } from './images.ts'

// Feature discovery never grants access. Permissions are still negotiated at launch.
export const hostCapabilities = [
  'actions.review',
  'settings.optionRules',
  'images.generationText',
  'settings.integer',
  'settings.nonBlank',
  'generation.draftResult',
  'messages.state',
  'panel.sidebar',
  'panel.subscriptions',
  'panel.snapshot',
  'events.navigation',
  'context.records',
] as const
const supported = new Set<string>(hostCapabilities)
export function missingCapabilities(manifest: { requires?: string[] }) {
  return manifest.requires?.filter((key) => !supported.has(key)) ?? []
}
export const presetRunnerId = 'nobot.scripts'
export const pluginId = z
  .string()
  .regex(/^[a-z][a-z0-9_-]*(?:\.[a-z][a-z0-9_-]*)*$/)
  .max(80)
const scalar = z.union([z.string().max(120), z.boolean(), z.number().finite()])
const condition = z.union([scalar, z.array(scalar).min(1).max(20)])
const field = {
  key,
  label: text,
  description: z.string().max(500).optional(),
  section: text.optional(),
  when: z.record(key, condition).optional(),
}
const number = z.number().finite()
const option = z.string().min(1).max(120)
const options = z.array(option).min(1).max(100)
const setting = z.discriminatedUnion('type', [
  z.strictObject({ ...field, type: z.literal('boolean'), default: z.boolean() }),
  z.strictObject({
    ...field,
    type: z.literal('text'),
    default: z.string().max(4000),
    nonBlank: z.boolean().optional(),
    multiline: z.boolean().optional(),
    byCharacter: z
      .array(z.strictObject({ key, label: text }))
      .min(1)
      .max(12)
      .optional(),
    template: z.boolean().optional(),
    inline: z.boolean().optional(),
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
    integer: z.boolean().optional(),
    min: number.optional(),
    max: number.optional(),
  }),
  z.strictObject({
    ...field,
    type: z.literal('select'),
    default: option,
    options,
    optionRules: z
      .array(z.strictObject({ when: z.record(key, condition), options }))
      .min(1)
      .max(100)
      .optional(),
  }),
])
export type PluginSetting = z.infer<typeof setting>
export const maxActionInput = 40000
export const actionInput = z
  .string()
  .max(maxActionInput)
  .refine((value) => !!value.trim())
const actionText = z
  .string()
  .max(80000)
  .refine((value) => !!value.trim())
export const imageActionResult = z.strictObject({
  images: messageImages,
  text: actionText.optional(),
  background: z.boolean().optional(),
  generationText: actionInput.optional(),
})
export const actionResult = z.union([z.strictObject({ text: actionText }), imageActionResult])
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
  z.strictObject({
    op: z.literal('discover'),
    group: key.optional(),
    values: pluginValues.optional(),
    revision: z.number().int().nonnegative().optional(),
  }),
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
      gallery: z.boolean().optional(),
      swipeGenerate: z.boolean().optional(),
      messageSource: inputSource.optional(),
      commands: z.array(pluginId).max(32).optional(),
      intercept: z.record(key, condition).optional(),
      commandSettings: z.array(key).max(20).optional(),
      cardExtension: key.optional(),
      avatarSetting: key.optional(),
      materials: z
        .partialRecord(
          inputSource,
          z.strictObject({
            lines: z.number().int().min(0).max(24),
            character: z.boolean().optional(),
            user: z.boolean().optional(),
            scene: z.boolean().optional(),
            raw: z.boolean().optional(),
          }),
        )
        .optional(),
      overrides: z.array(key).max(30).optional(),
    })
    .optional(),
  timeoutMs: z.number().int().min(1).max(600_000).optional(),
})
export type PluginAction = z.infer<typeof menuAction>

function validActionSettings(actions: PluginAction[], settings: PluginSetting[]) {
  const fields = new Map(settings.map((f) => [f.key, f]))
  const optIn = (key: string) => {
    const field = fields.get(key)
    return field?.type === 'boolean' && !field.default
  }
  // Commands and per-request overrides must not change credentials, their endpoints or consent switches.
  const protectedKeys = protectedFields(settings, actions)
  const writable = (key: string) => fields.has(key) && !protectedKeys.has(key)
  return actions.every(({ input, placement }) => {
    if (!input) return true
    if (input.intercept || input.commands || input.commandSettings || input.gallery) {
      if (placement !== 'chat' || !input.images) return false
    }
    if (input.intercept) {
      const entries = Object.entries(input.intercept)
      if (!entries.some(([key, value]) => value === true && optIn(key))) return false
      if (entries.some(([key]) => !fields.has(key) || fields.get(key)?.type === 'secret')) return false
    }
    if (input.avatarSetting && (!input.avatars || !optIn(input.avatarSetting))) return false
    if (input.messageSource && !input.sources?.includes(input.messageSource)) return false
    if (input.materials && Object.keys(input.materials).some((key) => !input.sources?.includes(key as InputSource)))
      return false
    if (input.rewriteField && fields.get(input.rewriteField)?.type !== 'text') return false
    return !input.commandSettings?.some((key) => !writable(key)) && !input.overrides?.some((key) => !writable(key))
  })
}

export const pluginManifest = z
  .strictObject({
    apiVersion: z.literal(1),
    requires: z
      .array(z.string().regex(/^[a-z][a-zA-Z0-9.-]{0,79}$/))
      .max(64)
      .refine((items) => new Set(items).size === items.length)
      .optional(),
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
        file: fileOptions.optional(),
        discovery: discovery.optional(),
        profileSet: profileSet.optional(),
        ownerFiles: key.optional(),
        discover: text.optional(),
        inspect: text.optional(),
        hint: z.string().max(2000).optional(),
        profiles: z.strictObject({ field: key, label: text, keys: z.array(key).min(1).max(20) }).optional(),
      })
      .optional(),
    settingsUI: settingsUI.optional(),
    actions: z.array(menuAction).max(64).default([]),
    settings: z.array(setting).max(100).default([]),
  })
  .refine(
    ({ settings, actions, resources }) =>
      (!resources?.document || settings.some((f) => f.key === resources.document && f.type === 'text')) &&
      new Set(actions.map((a) => a.id)).size === actions.length &&
      validActionSettings(actions, settings) &&
      new Set(settings.map((f) => f.key)).size === settings.length &&
      !!resolveValues(settings, {}) &&
      settings.every(
        (f) =>
          (f.type !== 'secret' || !f.urlKey || settings.some((s) => s.key === f.urlKey && s.type === 'text')) &&
          (f.type !== 'select' || (new Set(f.options).size === f.options.length && validOptionRules(f, settings))) &&
          Object.keys(f.when ?? {}).every(
            (dep) => dep !== f.key && settings.some((s) => s.key === dep && s.type !== 'secret'),
          ),
      ),
  )
  .refine(validForm)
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
  'generation.started',
  'generation.stream',
  'generation.finished',
  'history.loaded',
] as const
export type FrontendEvent = (typeof frontendEvents)[number]
export const dataPermissions = [
  'prompt.inject',
  'generation.draft',
  'commands.write',
  'messages.swipes',
  'messages.delete',
  'documents.read',
  'documents.write',
  'characterVariables.read',
  'characterVariables.write',
  'global.read',
  'global.write',
  'messages.read',
  'messages.write',
  'context.read',
  'context.write',
  'variables.read',
  'variables.write',
  'preset.read',
  'preset.write',
  'regex.read',
  'regex.write',
  'characterRegex.read',
  'characterRegex.write',
  'globalRegex.read',
  'globalRegex.write',
  'books.read',
  'books.write',
  'storage.read',
  'storage.write',
] as const
export type DataPermission = (typeof dataPermissions)[number]
export const promptPermissions = ['messages.read', 'preset.read', 'books.read', 'regex.read'] as const
export const cardScriptPermissions: readonly DataPermission[] = [...promptPermissions, 'variables.read']
export const panelCall = z.strictObject({
  revision: z.number().int().nonnegative(),
  op: z.enum(dataPermissions),
  args: z.unknown(),
})
export const panelAccess = z
  .array(z.enum(dataPermissions))
  .max(dataPermissions.length)
  .refine((list) => new Set(list).size === list.length)
// Keep cursor-dependent history and executable preset sources on their dedicated receipt paths.
export const snapshotKeys = [
  'variables',
  'characterVariables',
  'global',
  'documents',
  'storage',
  'books',
  'regex',
  'characterRegex',
  'globalRegex',
] as const
export const snapshotRequest = z.strictObject({
  revision: z.number().int().nonnegative(),
  keys: z
    .array(z.enum(snapshotKeys))
    .min(1)
    .max(snapshotKeys.length)
    .refine((keys) => new Set(keys).size === keys.length),
})
const subscriptions = z
  .array(z.enum([...snapshotKeys, 'messages', 'preset']))
  .max(snapshotKeys.length + 2)
  .refine((keys) => new Set(keys).size === keys.length)
export const panelPresentation = z.enum(['panel', 'floating', 'headless'])
export type PanelPresentation = z.infer<typeof panelPresentation>
// A trusted panel can describe a public metadata record that substitutes presentation
// text only when its stored source still matches the exact message on this branch.
const displaySource = z.strictObject({
  role: z.enum(['user', 'assistant']),
  field: key,
  text: key,
  matches: key,
  version: z.number().int().positive(),
  indexes: z.array(key).max(4).optional(),
  optionalIndexes: z.array(key).max(4).optional(),
})
export type DisplaySource = z.infer<typeof displaySource>
export const pluginPanel = z
  .strictObject({
    presentation: panelPresentation.optional(),
    // 旧版插件只能在注册时提交此字段，宿主与客户端共用归一化后的展示模式。
    floating: z.boolean().optional(),
    title: text,
    entry: z
      .string()
      .max(120)
      .regex(/^[a-zA-Z0-9_-][a-zA-Z0-9._-]*\.js$/)
      .optional(),
    html: z
      .string()
      .min(1)
      .max(512 * 1024)
      .optional(),
    fields: z
      .array(key)
      .max(100)
      .refine((keys) => new Set(keys).size === keys.length)
      .default([]),
    filters: z
      .array(z.enum(['dialogue', 'history', 'display', 'prompt', 'injections']))
      .max(5)
      .optional(),
    permissions: panelAccess.optional(),
    subscriptions: subscriptions.optional(),
    sidebar: z.boolean().optional(),
    api: z.enum(['native', 'compatibility']).optional(),
    displaySources: z.array(displaySource).min(1).max(4).optional(),
    start: z.literal('preset').optional(),
    events: z.array(z.enum(frontendEvents)).max(frontendEvents.length).optional(),
  })
  .refine((p) => (p.html === undefined ? !!p.entry : !!p.html.trim()))
  .refine((p) => p.floating === undefined || !p.presentation || p.presentation === (p.floating ? 'floating' : 'panel'))
  .refine((p) => !p.sidebar || (!p.floating && !p.start && (!p.presentation || p.presentation === 'panel')))
  .refine(
    (p) => !p.subscriptions || (!p.start && p.subscriptions.every((key) => p.permissions?.includes(`${key}.read`))),
  )
  .refine((p) => !p.start || p.permissions?.includes('preset.read'))
  .refine((p) => !p.displaySources || (p.start === 'preset' && p.filters?.includes('display')))
  .refine(
    (p) =>
      !p.filters?.includes('prompt') ||
      (p.start === 'preset' && promptPermissions.every((k) => p.permissions?.includes(k))),
  )
  .refine((p) => !p.filters?.includes('history') || p.filters.includes('dialogue'))
  .refine((p) => !p.filters?.includes('injections') || p.permissions?.includes('prompt.inject'))
  .refine((p) => !p.filters?.some((f) => f !== 'injections') || p.permissions?.includes('messages.read'))
  .transform(({ floating, presentation, html, ...panel }) => {
    const mode: PanelPresentation = presentation ?? (floating ? 'floating' : 'panel')
    return { ...panel, presentation: mode, html: html ?? '' }
  })
export type PluginPanelInput = z.input<typeof pluginPanel>
export type PluginPanel = z.infer<typeof pluginPanel>
export type PluginView = PluginManifest &
  PluginChange & {
    imageTool?: boolean
    active: boolean
    error?: string
    secrets?: string[]
    panel?: Omit<PluginPanel, 'html'> & { direct?: boolean; contextAutomation?: true }
  }

export function visibleSetting(field: Pick<PluginSetting, 'when'>, values: PluginValues, fields: PluginSetting[]) {
  return !field.when || matchesConditions(field.when, values, fields)
}

// Complete the draft before checking dependencies. Validation must preserve invalid saved values for correction.
export function settingValues(fields: PluginSetting[], values: PluginValues) {
  const result: PluginValues = {}
  for (const f of fields) {
    if (f.type === 'secret') continue
    result[f.key] = values[f.key] ?? f.default
  }
  return result
}

export function resolveValues(fields: PluginSetting[], values: PluginValues): PluginValues | undefined {
  const result = settingValues(fields, values)
  if (Object.keys(values).some((key) => !Object.hasOwn(result, key)) || invalidFields(fields, result).length) return
  return result
}
