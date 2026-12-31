import {
  type Effort,
  type Endpoint,
  effortLevels,
  type ModelCompatibility,
  type ModelInfo,
  type Protocol,
  type RequestAdjustment,
  type RequestFields,
} from '../../shared/endpoints.ts'

import type { ResolvedModel } from './models.ts'

export function usesCompletionControls(model: ResolvedModel) {
  return (
    model.api === 'openai-completions' &&
    (model.provider === 'compatible' || model.compatibility?.protocol === 'deepseek')
  )
}

// The request dialect belongs to the endpoint. A model name behind a gateway
// never grants permission to switch hosts or to use a provider-specific API.
export function endpointProtocol(baseUrl?: string, configured?: Endpoint['protocol']): Protocol {
  if (configured && configured !== 'auto') return configured
  if (baseUrl && URL.canParse(baseUrl)) {
    switch (new URL(baseUrl).origin) {
      case 'https://openrouter.ai':
        return 'openrouter'
      case 'https://api.deepseek.com':
        return 'deepseek'
      case 'https://api.openai.com':
        return 'openai'
    }
  }
  return 'compatible'
}

function modelName(id: string) {
  return id.toLowerCase().split('/').at(-1)!.split(':')[0]!
}

export function outputCaps(id: string) {
  if (/^gemini-4-(?:carbon|argon)(?:-|$)/.test(modelName(id))) return { stream: 65536, buffered: 32768 }
}

// Only the generation plan owns the response ceiling. A reasoning sub-budget is a separate control.
export const outputKeys = [
  'max_completion_tokens',
  'max_output_tokens',
  'max_tokens',
  'max_new_tokens',
  'maxCompletionTokens',
  'maxOutputTokens',
  'maxTokens',
  'maxNewTokens',
] as const
const budgetNames = new Set(outputKeys.map((name) => name.toLowerCase()))
const budgetField = (name: string) => budgetNames.has(name.toLowerCase())
export function overridesOutput({ body, omit }: RequestFields) {
  if (omit?.some(budgetField)) return true
  if (!body) return false
  for (const key of Object.keys(body)) {
    if (budgetField(key)) return true
    if (/^(?:generation_?config|config|extra_?body)$/i.test(key)) {
      const options = record(body[key])
      if (options && Object.keys(options).some(budgetField)) return true
    }
  }
  return false
}

function defaults(name: string, protocol: ModelCompatibility['protocol']): Partial<ModelCompatibility> {
  const claude = /^claude-(?:opus|sonnet|haiku)-(\d+)(?:[.-](\d{1,2}))?(?:-|$)/.exec(name)
  if (claude || /^claude-(?:fable|mythos)(?:-|$)/.test(name)) {
    const major = Number(claude?.[1] ?? 5)
    const minor = Number(claude?.[2] ?? 0)
    if (major >= 5 || (major === 4 && minor >= 7))
      return {
        lastAssistant: 'user',
        sampling: 'omit',
        efforts: major >= 5 && protocol !== 'native' ? [] : ['low', 'medium', 'high', 'xhigh', 'max'],
      }
    if (major === 4 && minor === 6)
      return { lastAssistant: 'user', sampling: 'limited', efforts: ['none', 'low', 'medium', 'high', 'max'] }
    if (major === 4) return { sampling: 'limited', userWhileThinking: true }
  }
  if (/^claude-3[.-]7-sonnet(?:-|$)/.test(name)) return { userWhileThinking: true }
  if (/^gemini-(?:4(?:\.\d+)?|helium|3\.[678]-flash|3\.5-flash-lite)(?:-|$)/.test(name)) {
    const efforts: Effort[] = ['low', 'medium', 'high']
    if (/^gemini-(?:helium|3\.[56]-)/.test(name)) efforts.unshift('minimal')
    if (/^gemini-(?:helium|4-(?:hydrogen|neon))/.test(name)) efforts.push('xhigh')
    return { lastAssistant: 'user', sampling: 'omit', singleChoice: true, efforts }
  }
  if (/^gemini-3(?:\.\d+)?-pro(?:-|$)/.test(name)) return { efforts: ['low', 'high'] }
  if (protocol === 'deepseek')
    return { singleChoice: true, omit: ['logit_bias', 'top_k', 'min_p', 'top_a', 'repetition_penalty'] }
  if (protocol === 'native') return {}
  if (/^(?:o[134]|gpt-[56](?:\.\d+)?)(?:-|$)/.test(name)) {
    const optional = /^gpt-5\.[1-4](?:-|$)/.test(name) && !name.includes('chat-latest')
    return {
      tokenField: 'max_completion_tokens',
      sampling: optional ? 'preserve' : 'omit',
      ...(optional && { samplingWhileThinking: true }),
      omit: ['frequency_penalty', 'presence_penalty', 'stop', 'logit_bias'],
      ...(/^o1(?:-|$)/.test(name) && { singleChoice: true }),
    }
  }
  return {}
}

export function modelCompatibility(
  id: string,
  { manual, reported }: ModelInfo = {},
  connection: ModelCompatibility['protocol'] = 'compatible',
): ModelCompatibility {
  const protocol = manual?.protocol ?? connection
  const base = defaults(modelName(id), protocol)
  // A general support declaration cannot erase a known model's more precise level restrictions.
  const levels = manual?.efforts ?? (Array.isArray(reported?.efforts) ? reported.efforts : base.efforts)
  const budget = manual?.reasoningBudget ?? reported?.reasoningBudget
  const input = manual?.input ?? reported?.input ?? (modelName(id) === 'deepseek-v4-pro' ? 'text' : undefined)
  return {
    protocol,
    tokenField: manual?.tokenField ?? reported?.tokenField ?? base.tokenField ?? 'max_tokens',
    lastAssistant: manual?.lastAssistant ?? reported?.lastAssistant ?? base.lastAssistant ?? 'preserve',
    sampling: manual?.sampling ?? base.sampling ?? 'preserve',
    ...(input && { input }),
    ...(Array.isArray(levels) && { efforts: levels }),
    ...(protocol === 'openrouter' && budget && levels?.length !== 0 && { reasoningBudget: true }),
    ...(base.userWhileThinking &&
      !manual?.lastAssistant &&
      reported?.lastAssistant !== 'user' && { userWhileThinking: true }),
    ...(base.samplingWhileThinking && !manual?.sampling && { samplingWhileThinking: true }),
    ...(base.omit && manual?.sampling !== 'preserve' && { omit: base.omit }),
    ...(base.singleChoice && { singleChoice: true }),
  }
}

// Do not raise a requested thinking budget or substitute an enabled level for off.
function resolveEffort(requested: Effort, allowed: Effort[]) {
  if (allowed.includes(requested)) return requested
  if (requested === 'none') return
  const rank = (v: Effort) => effortLevels.indexOf(v === 'min' ? 'minimal' : v)
  return effortLevels.findLast((v) => v !== 'none' && allowed.includes(v) && rank(v) <= rank(requested))
}

const samplingKeys = [
  'temperature',
  'top_p',
  'top_k',
  'top_a',
  'min_p',
  'frequency_penalty',
  'presence_penalty',
  'repetition_penalty',
  'seed',
] as const

export function record(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>
}

// An explicit endpoint policy wins over a preset, including on shared routes.
export function acceptsReasoningBudget(model: ResolvedModel) {
  if (!model.compatibility?.reasoningBudget || !usesCompletionControls(model)) return false
  const { body, omit } = model.requestFields ?? {}
  const custom = record(body?.reasoning)
  return (
    !omit?.includes('reasoning') &&
    body?.reasoning_effort === undefined &&
    (body?.reasoning === undefined || !!custom) &&
    custom?.enabled !== false &&
    custom?.max_tokens === undefined &&
    custom?.effort === undefined
  )
}

export function thinkingActive(params: Record<string, unknown>) {
  const type = record(params.thinking)?.type
  if (type === 'enabled' || type === 'disabled') return type === 'enabled'
  const reasoning = record(params.reasoning)
  if (typeof reasoning?.enabled === 'boolean') return reasoning.enabled
  const effort = reasoning?.effort ?? params.reasoning_effort
  return (effort !== undefined && effort !== 'none') || typeof reasoning?.max_tokens === 'number'
}

// Normalize only fresh controls. Never copy custom parameters, stop sequences,
// bias maps or arbitrary provider values into diagnostics.
export function applyControls(
  params: Record<string, unknown>,
  policy: ModelCompatibility,
  changes?: RequestAdjustment[],
) {
  const set = (field: string, to: RequestAdjustment['to']) => {
    const value = params[field]
    if (value === undefined || value === to) return
    if (to === null) delete params[field]
    else params[field] = to
    const scalar =
      typeof value === 'number' ||
      typeof value === 'boolean' ||
      (field === 'reasoning_effort' && effortLevels.includes(value as Effort))
    changes?.push({ field, from: scalar ? (value as RequestAdjustment['from']) : true, to })
  }
  if (policy.efforts) {
    const level = params.reasoning_effort
    if (!policy.efforts.length) {
      for (const key of ['reasoning_effort', 'include_reasoning', 'reasoning', 'thinking']) set(key, null)
    } else if (effortLevels.includes(level as Effort)) {
      set('reasoning_effort', resolveEffort(level as Effort, policy.efforts) ?? null)
    }
  }
  if (policy.sampling === 'omit' || (policy.samplingWhileThinking && thinkingActive(params))) {
    for (const key of samplingKeys) set(key, null)
  } else if (policy.sampling === 'limited') {
    if (typeof params.top_p === 'number' && params.top_p < 1) set('temperature', null)
    else {
      if (typeof params.temperature === 'number' && params.temperature > 1) set('temperature', 1)
      set('top_p', null)
    }
  }
  for (const key of policy.omit ?? []) set(key, null)
  return params
}
