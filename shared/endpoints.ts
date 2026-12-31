export const connectionDefaults = { contextWindow: 65536, maxTokens: 8192 } as const
// Generation deadlines use seconds in the editor, API and saved endpoint settings.
export const generationTimeouts = { first: 120, idle: 60, buffered: 300 } as const
export const maxGenerationTimeout = 3600
export type GenerationTimeouts = Partial<Record<keyof typeof generationTimeouts, number>>
export const tokenEncodings = ['cl100k_base', 'o200k_base'] as const
export type TokenEncoding = (typeof tokenEncodings)[number]
export type ModelLimits = { contextWindow: number; maxTokens: number; encoding?: TokenEncoding }
export const protocols = ['compatible', 'openai', 'openrouter', 'deepseek'] as const
export type Protocol = (typeof protocols)[number]
export const tokenFields = ['max_tokens', 'max_completion_tokens'] as const
export const inputModes = ['text', 'image'] as const
export const assistantEndings = ['preserve', 'user'] as const
export const samplingPolicies = ['preserve', 'limited', 'omit'] as const
export const effortLevels = ['none', 'min', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
export type Effort = (typeof effortLevels)[number]
export interface ModelCompatibility {
  protocol: Protocol | 'native'
  tokenField: (typeof tokenFields)[number]
  input?: (typeof inputModes)[number]
  userWhileThinking?: boolean
  samplingWhileThinking?: boolean
  omit?: string[]
  lastAssistant: (typeof assistantEndings)[number]
  sampling: (typeof samplingPolicies)[number]
  efforts?: Effort[]
  reasoningBudget?: boolean
  singleChoice?: boolean
}
export type ModelSettings = Partial<ModelLimits> & {
  calibrate?: boolean
  protocol?: Protocol
  tokenField?: ModelCompatibility['tokenField']
  input?: ModelCompatibility['input']
  lastAssistant?: ModelCompatibility['lastAssistant']
  sampling?: ModelCompatibility['sampling']
  efforts?: Effort[] | 'preserve'
  reasoningBudget?: boolean
}
export type ModelInfo = { manual?: ModelSettings; reported?: ModelSettings }
export type RequestAdjustment = { field: string; from: string | number | boolean; to: string | number | boolean | null }
export type LimitSource = 'catalog' | 'provider' | 'model' | 'connection' | 'shared'
export interface ModelCapacity extends ModelLimits {
  windowSource?: LimitSource
  outputSource?: LimitSource
  outputCaps?: { stream: number; buffered: number }
}

export type BudgetSource = LimitSource | 'preset' | 'preferences' | 'automatic'
export function effectiveBudget(
  model: ModelCapacity,
  requestedWindow?: number,
  requestedOutput?: number | null,
  outputOrigin: 'preset' | 'preferences' = 'preset',
  stream = true,
) {
  function resolve(
    limit: number,
    source: LimitSource = 'catalog',
    requested?: number | null,
    origin: BudgetSource = 'preset',
  ): [number, BudgetSource] {
    if (requested != null && (source === 'connection' || requested <= limit)) return [requested, origin]
    return [limit, source]
  }
  const [window, windowSource] = resolve(model.contextWindow, model.windowSource, requestedWindow)
  // Leave space for input in small windows when no reply length was requested.
  const [desired, origin] =
    requestedOutput == null && Math.ceil(window / 4) < model.maxTokens
      ? [Math.ceil(window / 4), 'automatic' as const]
      : resolve(model.maxTokens, model.outputSource, requestedOutput, outputOrigin)
  const cap = model.outputCaps?.[stream ? 'stream' : 'buffered']
  const limited = cap !== undefined && cap < desired
  return {
    window,
    output: limited ? cap : desired,
    windowSource,
    outputSource: limited ? ('catalog' as const) : origin,
    requestedWindow,
    requestedOutput: requestedOutput ?? undefined,
  }
}

export function modelEncoding(name: string): TokenEncoding {
  return /(?:gpt-4(?:o|\.1|\.5)|gpt-[56]|(?:^|\/)o[134]\b)/i.test(name) ? 'o200k_base' : 'cl100k_base'
}

export const recentModelLimit = 12
export type ModelPreference = { model: string; alias: string; favorite: boolean; recent: boolean }

export interface RequestFields {
  body?: Record<string, unknown>
  omit?: string[]
}

export interface Endpoint extends RequestFields {
  auth?: 'bearer' | 'none'
  timeouts?: GenerationTimeouts
  headerNames?: string[]
  reasoning?: boolean
  protocol?: Protocol | 'auto'
  id: string
  name: string
  baseUrl: string
  revision: number
  contextWindow: number
  maxTokens: number
}

// Validate before normalizing. Native adapters own their paths, including an empty prefix.
export function providerAddress(value: string) {
  const text = value.trim()
  if (!/^https?:\/\//i.test(text) || /[?#\\\p{Cc}]/u.test(text) || !URL.canParse(text)) return null
  const url = new URL(text)
  if (url.username || url.password) return null
  return url
}

// A saved proxy prefix may itself end in /models. Strip the operation only on new input.
export function endpointBase(value: string, saved?: string) {
  const url = providerAddress(value)
  if (!url) return null
  if (value.trim() === saved) return saved
  const prefix = url.pathname.replace(/\/+$/, '').replace(/\/(chat\/completions|models)$/, '')
  return url.origin + (prefix || (url.pathname === '/' ? '/v1' : ''))
}
