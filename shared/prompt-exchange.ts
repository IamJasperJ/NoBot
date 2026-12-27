import type { Preset, PromptTrigger } from '../src/prompt/preset.ts'

export const promptBlockLimit = 512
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
  showThoughts: 'show_thoughts',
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
export function exportCompletion(p: Preset) {
  const blocks = exportBlocks(p)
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
    ...(p.regex && { extensions: { regex_scripts: p.regex.scripts } }),
    ...fields(generationKeys, p.generation),
    ...fields(completionKeys, p.completion),
    prompts: blocks.prompts,
    prompt_order: [{ character_id: 100001, order: blocks.prompt_order }],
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
    staticText: number
  }
  scriptsBlocked?: number
  variableMacros?: boolean
  applied: string[]
  unsupported: string[]
  blocked: string[]
  orderId?: string
  conflicts: string[]
}
