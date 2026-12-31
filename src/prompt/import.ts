import { z } from 'zod'
import {
  activeOrderId,
  completionKeys,
  exchangeOrder,
  generationKeys,
  globalOrderId,
  presetArchive,
  promptBlockLimit,
} from '../../shared/prompt-exchange.ts'
import { DomainError } from '../i18n/index.ts'
import { importLoreSettings } from '../lore/settings.ts'
import { presetExtensions } from '../regex/preset.ts'
import { captureOrders, hasVariableWrites, type PreparedPreset, promptOrders, readArchive } from './archive.ts'
import { completionSchema, importGeneration } from './generation.ts'
import { builtins, definitionSchema, type Preset, type PromptTrigger, presetSchema, promptRole } from './preset.ts'
import { presetScripts } from './scripts.ts'

const stPrompt = z.object({
  identifier: z.string(),
  name: z.string().optional(),
  content: z.string().nullish(),
  role: promptRole.optional(),
  injection_position: z.number().optional(),
  injection_depth: z.number().optional(),
  injection_order: z.number().optional(),
  injection_trigger: z.array(z.string()).nullish(),
  forbid_overrides: z.boolean().optional(),
  marker: z.boolean().optional(),
  enabled: z.boolean().optional(),
})
const stPreset = z.object({
  name: z.string().optional(),
  main_prompt: z.string().optional(),
  nsfw_prompt: z.string().optional(),
  jailbreak_prompt: z.string().optional(),
  names_in_completion: z.boolean().optional(),
  assistant_prefill: z.string().optional(),
  prompts: z.array(stPrompt).max(promptBlockLimit).optional(),
  prompt_order: promptOrders.optional(),
  group_nudge_prompt: z.string().optional(),
  continue_nudge_prompt: z.string().optional(),
  impersonation_prompt: z.string().optional(),
  send_if_empty: z.string().optional(),
  new_chat_prompt: z.string().optional(),
  new_group_chat_prompt: z.string().optional(),
  new_example_chat_prompt: z.string().optional(),
  personality_format: z.string().optional(),
  scenario_format: z.string().optional(),
  wi_format: z.string().optional(),
  names_behavior: z.number().int().optional(),
  squash_system_messages: z.boolean().optional(),
  world_info_settings: z.record(z.string(), z.unknown()).optional(),
})

const triggers = new Map<string, PromptTrigger>([
  ['normal', 'ask'],
  ['swipe', 'swipe'],
  ['regenerate', 'regenerate'],
  ['quiet', 'quiet'],
  ['continue', 'continue'],
  ['impersonate', 'impersonate'],
])

const record = z.record(z.string(), z.unknown())
const blockedKey =
  /(?:api[_-]?key|secrets?|tokens?_(?:key|auth)|^proxy|proxy_password|custom_url|reverse_proxy|headers?|custom_(?:include|exclude)_body|chat_completion_source|(?:^|_)model$|^(?:tools|functions|messages|extensions|samplingParams)$)/i
const samplerKeys = new Set<string>([
  'bias_presets',
  'bias_preset_selected',
  ...Object.values(generationKeys),
  ...Object.values(completionKeys),
])
const knownKeys = new Set([
  'bias_presets',
  'bias_preset_selected',
  ...Object.keys(stPreset.shape),
  ...Object.values(generationKeys),
  ...Object.values(completionKeys),
])
function extractSource(raw: unknown) {
  const envelope = record.parse(raw)
  const bundle = 'type' in envelope && 'version' in envelope && 'data' in envelope
  const file = bundle ? record.parse(envelope.data) : envelope
  const orders = file.prompt_order
  if (!bundle) return { file, bundle }
  const prompt_order = Array.isArray(orders)
    ? orders.length === 0
      ? undefined
      : orders[0]?.identifier
        ? [{ character_id: globalOrderId, order: orders }]
        : orders
    : orders
      ? [orders]
      : undefined
  return { file: { ...file, prompt_order } as Record<string, unknown>, bundle }
}
function completionFields(raw: Record<string, unknown>, unsupported: Set<string>) {
  const biasName = typeof raw.bias_preset_selected === 'string' ? raw.bias_preset_selected : undefined
  const presets = raw.bias_presets
  const terms =
    presets && typeof presets === 'object' && biasName && Object.hasOwn(presets, biasName)
      ? Reflect.get(presets, biasName)
      : undefined
  const entries = completionSchema.shape.biasTerms.safeParse(terms)
  if (biasName && biasName !== 'Default (none)' && (!entries.success || !entries.data))
    unsupported.add('bias_preset_selected')
  if (presets && !entries.data) unsupported.add('bias_presets')
  return completionSchema.parse({
    ...(!!(raw.assistant_prefill || raw.assistant_impersonation) && { prefillScope: 'anthropic' }),
    biasName,
    biasTerms: entries.data,
    ...Object.fromEntries(
      Object.entries(completionKeys)
        .filter(([, key]) => raw[key] != null && !(key === 'reasoning_effort' && raw[key] === ''))
        .map(([field, key]) => [field, raw[key]]),
    ),
  })
}

// Keep script attachments out of the SDK's prompt definition and the serialized import report.
export function importPreset(...args: Parameters<typeof preparePresetImport>) {
  const { preset, report } = preparePresetImport(...args)
  return { preset, ...report }
}

export function preparePresetImport(
  source: unknown,
  name?: string,
  orderId?: string,
  includeGeneration = true,
  merge?: { preset: Preset; replace: boolean; useOrder: boolean },
): PreparedPreset {
  if (source && typeof source === 'object') {
    const archive = 'spec' in source && source.spec === presetArchive
    const native = 'order' in source && 'formats' in source
    if (archive || native) {
      if (merge || orderId !== undefined || !includeGeneration)
        throw new DomainError('PRESET_IMPORT_INVALID', { field: 'spec' })
      return readArchive(archive ? source : { spec: presetArchive, version: 1, preset: source }, name)
    }
  }
  const { file, bundle } = extractSource(source)
  // Some settings exports wrap stop strings as a JSON-encoded array.
  if (
    file.custom_stopping_strings !== undefined &&
    file.custom_stopping_strings !== '' &&
    includeGeneration &&
    !merge
  ) {
    if (file.stop !== undefined) throw new DomainError('PRESET_IMPORT_INVALID', { field: 'stop' })
    const value = file.custom_stopping_strings
    try {
      file.stop = typeof value === 'string' ? JSON.parse(value) : value
    } catch {
      throw new DomainError('PRESET_IMPORT_INVALID', { field: 'custom_stopping_strings' })
    }
    delete file.custom_stopping_strings
  }
  const data = stPreset.parse(file)
  const active = merge ? undefined : activeOrderId(file.extensions)
  if (active !== undefined) {
    if (!data.prompt_order?.some((g) => String(g.character_id) === String(globalOrderId)))
      throw new DomainError('PROMPT_ORDER_MISSING')
    data.prompt_order = exchangeOrder(data.prompt_order, active)
    orderId ??= String(active)
  }
  const extensions = presetExtensions(merge ? undefined : file.extensions)
  const { scripts, skipped: scriptsBlocked } = presetScripts(merge ? undefined : file.extensions)
  // Legacy presets store three prompts at the top level. Mixed presets use the same import path.
  const flat = { main: data.main_prompt, nsfw: data.nsfw_prompt, jailbreak: data.jailbreak_prompt }
  if (
    ![...samplerKeys].some((k) => file[k] !== undefined) &&
    data.prompts === undefined &&
    !data.world_info_settings &&
    !Object.values(flat).some((v) => v !== undefined)
  )
    throw new DomainError('PRESET_UNRECOGNIZED')
  const base = merge?.preset ?? builtins.get('tavern')!
  const definitions = new Map(base.prompts.map((p) => [p.identifier, p]))
  for (const p of builtins.get('world')!.prompts) if (!definitions.has(p.identifier)) definitions.set(p.identifier, p)
  for (const [id, content] of Object.entries(flat)) {
    if (content !== undefined) definitions.set(id, { ...definitions.get(id)!, content })
  }
  const unsupported = new Set<string>()
  const blocked: string[] = []
  const applied: string[] = []
  const conflicts: string[] = []
  for (const key of Object.keys(file)) {
    if (key === 'extensions' && !merge) {
      if (extensions.regex)
        applied.push(
          `extensions.${extensions.regex.source === 'regex_scripts' ? 'regex_scripts' : 'SPreset.RegexBinding.regexes'}`,
        )
      if (extensions.invalid) unsupported.add('extensions.regex_scripts')
      if (file.extensions && typeof file.extensions === 'object') {
        for (const name of Object.keys(file.extensions)) {
          if (name === 'regex_scripts') continue
          if (name === 'nobot' && active !== undefined) {
            applied.push('extensions.nobot.active_order')
            continue
          }
          if (name === 'tavern_helper' && scripts.length) {
            applied.push('extensions.tavern_helper.scripts')
            continue
          }
          if (name === 'SPreset') {
            const other = Reflect.get(file.extensions, name)
            if (other && typeof other === 'object' && Object.keys(other).some((k) => k !== 'RegexBinding'))
              blocked.push('extensions.SPreset')
          } else blocked.push(`extensions.${name}`)
        }
      }
    } else if (blockedKey.test(key)) blocked.push(key)
    else if ((!includeGeneration || merge) && samplerKeys.has(key)) unsupported.add(key)
    else if (knownKeys.has(key)) applied.push(key)
    else unsupported.add(key)
  }
  const skipped = new Set<string>()
  for (const p of data.prompts ?? []) {
    if (merge && definitions.has(p.identifier)) {
      conflicts.push(p.identifier)
      if (!merge.replace) continue
    }
    if (p.marker && !definitions.has(p.identifier)) {
      unsupported.add(p.identifier)
      skipped.add(p.identifier)
      continue
    }
    const mapped = new Set<PromptTrigger>()
    for (const raw of p.injection_trigger ?? []) {
      const kind = triggers.get(raw.toLowerCase())
      if (kind) mapped.add(kind)
      else unsupported.add(raw)
    }
    if (p.injection_trigger?.length && !mapped.size) skipped.add(p.identifier)
    definitions.set(
      p.identifier,
      definitionSchema.parse({
        identifier: p.identifier,
        name: p.name,
        role: p.role,
        content: p.content ?? definitions.get(p.identifier)?.content ?? '',
        depth: p.injection_position === 1 ? (p.injection_depth ?? 0) : null,
        order: p.injection_order,
        triggers: [...mapped],
        forbidOverrides: p.forbid_overrides,
      }),
    )
  }
  const utilities = {
    groupNudge: data.group_nudge_prompt,
    continueNudge: data.continue_nudge_prompt,
    follow: data.send_if_empty,
  }
  for (const [id, content] of Object.entries(utilities)) {
    if (content !== undefined) definitions.set(id, { ...definitions.get(id)!, content })
  }
  const names = data.names_behavior ?? (data.names_in_completion ? 1 : 0)
  if (![-1, 0, 1, 2].includes(names)) unsupported.add('names_behavior')
  const selected =
    merge && !merge.useOrder
      ? undefined
      : orderId === undefined
        ? (data.prompt_order?.find((o) => String(o.character_id) === String(globalOrderId)) ?? data.prompt_order?.[0])
        : data.prompt_order?.find((o) => String(o.character_id) === orderId)
  if (orderId !== undefined && !selected && (!merge || merge.useOrder)) throw new DomainError('PROMPT_ORDER_MISSING')
  const usable = (s: Preset['order'][number]) => {
    if (!definitions.has(s.identifier)) unsupported.add(s.identifier)
    return definitions.has(s.identifier) && !skipped.has(s.identifier)
  }
  const order = (selected?.order ?? base.order).filter(usable)
  const orderProfiles = merge ? undefined : captureOrders(data.prompt_order, selected, usable)
  // A preset without prompt_order still needs its custom blocks, in their original relative order.
  if (!selected || (bundle && !order.some((s) => s.identifier === 'chatHistory'))) {
    if (selected) {
      const ids = new Set(order.map((s) => s.identifier))
      order.push(...base.order.filter((s) => !ids.has(s.identifier)))
    }
    const defaults = new Set(order.map((p) => p.identifier))
    const custom = (data.prompts ?? []).filter((p) => !defaults.has(p.identifier) && !skipped.has(p.identifier))
    const history = order.findIndex((p) => p.identifier === 'chatHistory')
    order.splice(history, 0, ...custom.map((p) => ({ identifier: p.identifier, enabled: p.enabled ?? true })))
  }
  // Insert NoBot blocks without reordering imported prompts. World blocks stay empty in the default tavern.
  function insert(ids: string[], before: string) {
    const i = order.findIndex((s) => s.identifier === before)
    const extra = ids.filter((id) => !skipped.has(id) && !order.some((s) => s.identifier === id))
    order.splice(i === -1 ? order.length : i, 0, ...extra.map((identifier) => ({ identifier, enabled: true })))
  }
  insert(['worldDefinition', 'groupMembers', 'location', 'authorsNote', 'charDepth', 'summary'], 'chatHistory')
  insert(['storyTime', 'follow', 'groupNudge', 'continueNudge'], 'jailbreak')
  const completion = includeGeneration && !merge ? completionFields(file, unsupported) : {}
  const report = {
    regex: extensions.summary,
    scriptsBlocked,
    variableMacros: hasVariableWrites(order, definitions),
    applied: applied.filter((k) => !unsupported.has(k)),
    blocked,
    unsupported: [...unsupported],
    orderId: selected?.character_id?.toString(),
    conflicts,
  }
  if (merge) {
    const preset = presetSchema.parse({ ...base, order, prompts: [...definitions.values()] })
    return { preset, report, scripts }
  }
  const generation = includeGeneration ? importGeneration(file) : undefined
  const preset = presetSchema.parse({
    ...base,
    ...(Object.values(completion).some((value) => value !== undefined) ? { completion } : {}),
    ...importLoreSettings(data.world_info_settings ?? {}),
    ...(extensions.regex && { regex: extensions.regex }),
    ...(generation && Object.keys(generation).length ? { generation } : {}),
    name: name ?? data.name ?? 'Imported',
    names: names === -1 ? 'none' : names === 1 ? 'completion' : names === 2 ? 'content' : 'default',
    squashSystemMessages: data.squash_system_messages,
    formats: {
      newChat: data.new_chat_prompt ?? base.formats.newChat,
      newGroupChat: data.new_group_chat_prompt ?? base.formats.newGroupChat,
      newExampleChat: data.new_example_chat_prompt ?? base.formats.newExampleChat,
      impersonation: data.impersonation_prompt,
      personality: data.personality_format,
      scenario: data.scenario_format,
      worldInfo: data.wi_format,
    },
    prompts: [...definitions.values()],
    order,
  })
  return { preset: orderProfiles ? { ...preset, orderProfiles } : preset, report, scripts }
}
