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
