export const connectionDefaults = { contextWindow: 65536, maxTokens: 8192 } as const
export const tokenEncodings = ['cl100k_base', 'o200k_base'] as const
export type TokenEncoding = (typeof tokenEncodings)[number]
export type ModelLimits = { contextWindow: number; maxTokens: number; encoding?: TokenEncoding }
export type ModelInfo = { manual?: Partial<ModelLimits>; reported?: Partial<ModelLimits> }
export type LimitSource = 'catalog' | 'provider' | 'model' | 'connection' | 'shared'
export interface ModelCapacity extends ModelLimits {
  windowSource?: LimitSource
  outputSource?: LimitSource
}

export type BudgetSource = LimitSource | 'preset' | 'preferences' | 'automatic'
export function effectiveBudget(
  model: ModelCapacity,
  requestedWindow?: number,
  requestedOutput?: number | null,
  outputOrigin: 'preset' | 'preferences' = 'preset',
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
  const [output, outputSource] =
    requestedOutput == null && Math.ceil(window / 4) < model.maxTokens
      ? [Math.ceil(window / 4), 'automatic' as const]
      : resolve(model.maxTokens, model.outputSource, requestedOutput, outputOrigin)
  return { window, output, windowSource, outputSource, requestedWindow, requestedOutput: requestedOutput ?? undefined }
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
  headerNames?: string[]
  reasoning?: boolean
  id: string
  name: string
  baseUrl: string
  revision: number
  contextWindow: number
  maxTokens: number
}

// Normalize only known OpenAI paths, preserving custom proxy prefixes.
export function endpointBase(value: string, saved?: string) {
  const text = value.trim()
  if (!/^https?:\/\//i.test(text) || !URL.canParse(text)) return null
  if (text === saved) return saved
  const url = new URL(text)
  if (
    !['https:', 'http:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    text.includes('?') ||
    text.includes('#')
  )
    return null
  const prefix = url.pathname.replace(/\/+$/, '').replace(/\/(chat\/completions|models)$/, '')
  return url.origin + (prefix || (url.pathname === '/' ? '/v1' : ''))
}
