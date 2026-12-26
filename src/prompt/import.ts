import { z } from 'zod'
import { DomainError } from '../i18n/index.ts'
import { importLoreSettings } from '../lore/settings.ts'
import { importGeneration } from './generation.ts'
import { builtins, definitionSchema, presetSchema, promptRole, type Trigger } from './preset.ts'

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
  prompts: z.array(stPrompt).max(128).optional(),
  prompt_order: z
    .array(
      z.object({
        character_id: z.union([z.number(), z.string()]).optional(),
        order: z.array(z.object({ identifier: z.string(), enabled: z.boolean().default(true) })).max(128),
      }),
    )
    .max(300)
    .optional(),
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

const triggers = new Map<string, Trigger>([
  ['normal', 'ask'],
  ['swipe', 'retry'],
  ['regenerate', 'retry'],
  ['continue', 'continue'],
  ['impersonate', 'impersonate'],
])

// Import only known generation settings. Endpoints, credentials, tools and scripts stay local.
export function importPreset(source: unknown, name?: string, orderId?: string, includeGeneration = true) {
  const data = stPreset.parse(source)
  // Legacy presets store three prompts at the top level. Mixed presets use the same import path.
  const flat = { main: data.main_prompt, nsfw: data.nsfw_prompt, jailbreak: data.jailbreak_prompt }
  if (data.prompts === undefined && !data.world_info_settings && !Object.values(flat).some((v) => v !== undefined))
    throw new DomainError('PRESET_UNRECOGNIZED')
  const base = builtins.get('tavern')!
  const definitions = new Map(base.prompts.map((p) => [p.identifier, p]))
  for (const p of builtins.get('world')!.prompts) if (!definitions.has(p.identifier)) definitions.set(p.identifier, p)
  for (const [id, content] of Object.entries(flat)) {
    if (content !== undefined) definitions.set(id, { ...definitions.get(id)!, content })
  }
  const unsupported = new Set<string>()
  const skipped = new Set<string>()
  for (const p of data.prompts ?? []) {
    if (p.marker && !definitions.has(p.identifier)) {
      unsupported.add(p.identifier)
      skipped.add(p.identifier)
      continue
    }
    const mapped = new Set<Trigger>()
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
  if (data.assistant_prefill) unsupported.add('assistant_prefill')
  const names = data.names_behavior ?? (data.names_in_completion ? 1 : 0)
  if (![-1, 0, 1, 2].includes(names)) unsupported.add('names_behavior')
  const selected =
    orderId === undefined
      ? (data.prompt_order?.find((o) => String(o.character_id) === '100001') ?? data.prompt_order?.[0])
      : data.prompt_order?.find((o) => String(o.character_id) === orderId)
  if (orderId !== undefined && !selected) throw new DomainError('PROMPT_ORDER_MISSING')
  const order = (selected?.order ?? base.order).filter((s) => {
    if (!definitions.has(s.identifier)) unsupported.add(s.identifier)
    return definitions.has(s.identifier) && !skipped.has(s.identifier)
  })
  // A preset without prompt_order still needs its custom blocks, in their original relative order.
  if (!selected) {
    const defaults = new Set(base.order.map((p) => p.identifier))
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
  const generation = includeGeneration ? importGeneration(source) : undefined
  const preset = presetSchema.parse({
    ...base,
    ...importLoreSettings(data.world_info_settings ?? {}),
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
  return { preset, unsupported: [...unsupported] }
}
