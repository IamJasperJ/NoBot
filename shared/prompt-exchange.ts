import type { LoreSettings } from '../src/lore/settings.ts'
import type { Preset, PromptTrigger } from '../src/prompt/preset.ts'
import type { PresetScript } from '../src/prompt/scripts.ts'

export const promptBlockLimit = 512
export const strategies = ['evenly', 'characterFirst', 'globalFirst'] as const
// 同一份字段映射负责导入和导出。绑定的书名和角色清单留在本地。
export const scanFields = {
  scanDepth: 'world_info_depth',
  includeNames: 'world_info_include_names',
  matchWholeWords: 'world_info_match_whole_words',
  caseSensitive: 'world_info_case_sensitive',
  loreBudgetPercent: 'world_info_budget',
  loreBudget: 'world_info_budget_cap',
  recursive: 'world_info_recursive',
  recursion: 'world_info_max_recursion_steps',
  minActivations: 'world_info_min_activations',
  minActivationDepth: 'world_info_min_activations_depth_max',
  useGroupScoring: 'world_info_use_group_scoring',
} satisfies Record<Exclude<keyof LoreSettings, 'characterStrategy'>, string>
export const scanKeys = Object.keys(scanFields) as (keyof typeof scanFields)[]

export function exportLoreSettings(settings: LoreSettings) {
  return {
    ...Object.fromEntries(scanKeys.map((key) => [scanFields[key], settings[key]])),
    world_info_character_strategy: strategies.indexOf(settings.characterStrategy),
  }
}

export const generationKeys = {
  contextWindow: 'openai_max_context',
  maxTokens: 'openai_max_tokens',
  temperature: 'temperature',
  topP: 'top_p',
  frequencyPenalty: 'frequency_penalty',
  presencePenalty: 'presence_penalty',
  stop: 'stop',
  seed: 'seed',
  topK: 'top_k',
  topA: 'top_a',
  minP: 'min_p',
  repetitionPenalty: 'repetition_penalty',
} as const

export const completionKeys = {
  processing: 'custom_prompt_post_processing',
  stream: 'stream_openai',
  n: 'n',
  reasoningEffort: 'reasoning_effort',
  reasoningMaxTokens: 'reasoning_max_tokens',
  showThoughts: 'show_thoughts',
  allowUserName: 'allow_name1_display',
  allowActorName: 'allow_name2_display',
  disableGroupTrimming: 'disable_group_trimming',
  expandStops: 'custom_stopping_strings_macro',
  logitBias: 'logit_bias',
  prefill: 'assistant_prefill',
  impersonationPrefill: 'assistant_impersonation',
  continuePrefill: 'continue_prefill',
  continuePostfix: 'continue_postfix',
} as const

const triggerNames: Record<PromptTrigger, string[]> = {
  ask: ['normal'],
  follow: ['normal'],
  retry: ['swipe', 'regenerate'],
  swipe: ['swipe'],
  regenerate: ['regenerate'],
  summarize: ['quiet'],
  quiet: ['quiet'],
  continue: ['continue'],
  impersonate: ['impersonate'],
}
const markers = new Set([
  'worldInfoBefore',
  'worldInfoAfter',
  'personaDescription',
  'charDescription',
  'charPersonality',
  'scenario',
  'chatHistory',
  'dialogueExamples',
])
const internal = new Set([
  'authorsNote',
  'summary',
  'charDepth',
  'storyTime',
  'location',
  'worldDefinition',
  'groupMembers',
  'follow',
  'groupNudge',
  'continueNudge',
])
export function exportBlocks(preset: Preset, selection?: string) {
  const prompts = preset.prompts.filter(
    (p) => !internal.has(p.identifier) && (!selection || p.identifier === selection),
  )
  const ids = new Set(prompts.map((p) => p.identifier))
  return {
    prompts: prompts.map((p) => ({
      identifier: p.identifier,
      name: p.name ?? p.identifier,
      role: p.role,
      content: p.content,
      system_prompt:
        markers.has(p.identifier) || ['main', 'nsfw', 'jailbreak', 'enhanceDefinitions'].includes(p.identifier),
      marker: markers.has(p.identifier),
      injection_position: Number(p.depth !== null),
      injection_depth: p.depth ?? 4,
      injection_order: p.order,
      injection_trigger: [...new Set(p.triggers.flatMap((t) => triggerNames[t]))],
      forbid_overrides: p.forbidOverrides,
    })),
    prompt_order: preset.order.filter((s) => ids.has(s.identifier)),
  }
}
// 只存储未使用的顺序。当前组始终使用编辑后的实时顺序。
export type OrderProfiles = {
  active: number
  groups: { character_id?: number | string; order: Preset['order'] }[]
}
export type ExchangePreset = Preset & { orderProfiles?: OrderProfiles }
export type PresetFormat = 'native' | 'completion'
export const presetArchive = 'nobot_preset'

export const globalOrderId = 100001

export function activeOrderId(extensions: unknown) {
  if (!extensions || typeof extensions !== 'object' || !('nobot' in extensions)) return
  const meta = extensions.nobot
  if (!meta || typeof meta !== 'object' || !('active_order' in meta)) return
  const id = meta.active_order
  if (typeof id === 'number' && Number.isSafeInteger(id)) return id
  if (typeof id === 'string' && id.length && id.length <= 256) return id
}

// 酒馆的聊天补全只读取全局组。交换两个组的内容可保留两套布局，反向调用即可恢复原组。
export function exchangeOrder(groups: OrderProfiles['groups'], id: number | string) {
  if (String(id) === String(globalOrderId)) return groups
  const global = groups.find((g) => String(g.character_id) === String(globalOrderId))
  const local = groups.find((g) => String(g.character_id) === String(id))
  return groups.map((g) => {
    if (g === global) return local ? { ...g, order: local.order } : { ...g, character_id: id }
    if (g === local) return global ? { ...g, order: global.order } : { ...g, character_id: globalOrderId }
    return g
  })
}

function exportOrders(p: ExchangePreset, blocks: ReturnType<typeof exportBlocks>) {
  const profiles = p.orderProfiles
  if (!profiles) return { orders: [{ character_id: globalOrderId, order: blocks.prompt_order }] }
  const ids = new Set(blocks.prompts.map((p) => p.identifier))
  const groups = profiles.groups.map((group, i) => ({
    character_id: group.character_id,
    order: i === profiles.active ? blocks.prompt_order : group.order.filter((slot) => ids.has(slot.identifier)),
  }))
  const active = groups[profiles.active]!
  const id = active.character_id
  if (id == null || id === '') active.character_id = globalOrderId
  if (id == null || id === '' || String(id) === String(globalOrderId)) return { orders: groups }
  return { orders: exchangeOrder(groups, id), nobot: { active_order: id } }
}

export function exportCompletion(p: ExchangePreset, scripts: readonly PresetScript[] = []) {
  const blocks = exportBlocks(p)
  const { orders, nobot } = exportOrders(p, blocks)
  const content = (id: string) => p.prompts.find((d) => d.identifier === id)?.content
  function fields(map: Record<string, string>, values?: Record<string, unknown>) {
    return Object.fromEntries(
      Object.entries(map)
        .filter(([k]) => values?.[k] !== undefined)
        .map(([k, v]) => [v, values?.[k]]),
    )
  }
  return {
    ...(p.completion?.biasName && { bias_preset_selected: p.completion.biasName }),
    ...(p.completion?.biasName &&
      p.completion.biasTerms && { bias_presets: { [p.completion.biasName]: p.completion.biasTerms } }),
    name: p.name,
    world_info_settings: exportLoreSettings(p),
    ...((p.regex || scripts.length || nobot) && {
      extensions: {
        ...(nobot && { nobot }),
        ...(p.regex && { regex_scripts: p.regex.scripts }),
        ...(scripts.length && {
          tavern_helper: {
            scripts: scripts.map((script) => ({ type: 'script', enabled: true, ...script })),
          },
        }),
      },
    }),
    ...fields(generationKeys, p.generation),
    ...fields(completionKeys, p.completion),
    prompts: blocks.prompts,
    prompt_order: orders,
    names_behavior: { default: 0, none: -1, content: 2, completion: 1 }[p.names],
    squash_system_messages: p.squashSystemMessages,
    group_nudge_prompt: content('groupNudge'),
    continue_nudge_prompt: content('continueNudge'),
    send_if_empty: content('follow'),
    new_chat_prompt: p.formats.newChat,
    new_group_chat_prompt: p.formats.newGroupChat,
    new_example_chat_prompt: p.formats.newExampleChat,
    impersonation_prompt: p.formats.impersonation,
    personality_format: p.formats.personality,
    scenario_format: p.formats.scenario,
    wi_format: p.formats.worldInfo,
  }
}

export type ImportReport = {
  regex?: {
    source: string
    count: number
    available: number
    defaults: number
    conflicts: number[]
    truncated: number
    interactive: number
    richText: number
  }
  scriptsBlocked?: number
  variableMacros?: boolean
  applied: string[]
  unsupported: string[]
  blocked: string[]
  orderId?: string
  conflicts: string[]
}
