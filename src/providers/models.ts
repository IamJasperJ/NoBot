import { type Api, createModels, createProvider, envApiKeyAuth, type Model } from '@earendil-works/pi-ai'
import { openAICompletionsApi } from '@earendil-works/pi-ai/compat'
import { anthropicProvider } from '@earendil-works/pi-ai/providers/anthropic'
import { deepseekProvider } from '@earendil-works/pi-ai/providers/deepseek'
import { googleProvider } from '@earendil-works/pi-ai/providers/google'
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai'
import { openaiCodexProvider } from '@earendil-works/pi-ai/providers/openai-codex'
import type { RequestFields } from '../../shared/endpoints.ts'
import { DomainError } from '../i18n/index.ts'
import { credentials, readProviderKey, setProviderKey } from './credentials.ts'
import { endpoint, endpointKey, redactEndpointKeys } from './endpoints.ts'

// Restore Node's default TLS certificate checks before sending credentials.
if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') delete process.env.NODE_TLS_REJECT_UNAUTHORIZED

const compatible = createProvider<'openai-completions'>({
  id: 'compatible',
  name: 'OpenAI Compatible',
  models: [],
  auth: { apiKey: envApiKeyAuth('API key', ['COMPATIBLE_API_KEY']) },
  api: openAICompletionsApi(),
})

const providers = [
  { provider: openaiProvider(), prefix: 'OPENAI' },
  { provider: openaiCodexProvider(), prefix: null },
  { provider: anthropicProvider(), prefix: 'ANTHROPIC' },
  { provider: googleProvider(), prefix: 'GEMINI' },
  { provider: deepseekProvider(), prefix: 'DEEPSEEK' },
  { provider: compatible, prefix: 'COMPATIBLE' },
]

export const models = createModels({
  credentials,
  identity: { client: 'nobot' },
  // Pass the API key explicitly so a concurrent OAuth logout cannot switch billing to an environment key.
  authContext: { env: async () => undefined, fileExists: async () => false },
})
for (const { provider } of providers) {
  models.setProvider(provider)
}

export function supportsLogin(id: string) {
  return id === 'openai' || id === 'openai-codex'
}

export async function providerConfig(id: string) {
  const entry = providers.find(({ provider }) => provider.id === id)
  if (!entry) throw new DomainError('UNKNOWN_PROVIDER', { name: id })

  // Check local credentials here. Pi reads and refreshes tokens when sending the request.
  const oauth = supportsLogin(id) && (await models.checkAuth(id))?.type === 'oauth'
  const keyName = entry.prefix ? `${entry.prefix}_API_KEY` : undefined
  const local = entry.prefix && !oauth ? readProviderKey(id) : undefined
  const apiKey = local?.apiKey ?? (keyName && !oauth ? process.env[keyName]?.trim() : undefined)
  const baseUrl = local
    ? local.baseUrl
    : entry.prefix && apiKey
      ? process.env[`${entry.prefix}_BASE_URL`]?.trim()
      : undefined
  const source = oauth ? 'oauth' : local ? 'local' : apiKey ? 'environment' : 'none'
  let status = oauth ? '已保存 OAuth，使用官方端点' : apiKey ? '已设置 API Key' : '未登录'
  if (!oauth && !apiKey) {
    if (keyName) status += `，可设置 ${keyName}`
    if (supportsLogin(id)) status += '，可通过 OAuth 登录'
  }
  return { oauth, apiKey, baseUrl, status, source }
}

// Expose the model catalog and login status without returning credentials.
export async function listProviders() {
  return Promise.all(
    models.getProviders().map(async ({ id, name }) => {
      const { status, oauth, apiKey, source, baseUrl } = await providerConfig(id)
      return {
        id,
        name,
        status,
        oauth,
        source,
        configured: oauth || Boolean(apiKey && (id !== 'compatible' || baseUrl)),
        supportsLogin: supportsLogin(id),
        supportsKey: id !== 'openai-codex',
        endpoint: source === 'local' ? baseUrl : undefined,
        models: listModels(id),
      }
    }),
  )
}

export function listModels(provider: string) {
  return models.getModels(provider).map(({ id, name }) => ({ id: `${provider}/${id}`, name }))
}

// Split only at the first slash because model IDs can contain slashes.
export type ResolvedModel = Model<Api> & { requestFields?: RequestFields }
export function resolveModel(name: string): ResolvedModel {
  const slash = name.indexOf('/')
  if (slash < 1 || slash === name.length - 1) {
    throw new DomainError('INVALID_MODEL_NAME')
  }

  const route = name.slice(0, slash)
  // Route by connection ID so renaming a connection cannot change Pi's adapter or the remote model ID.
  const profile = route.startsWith('endpoint-') ? endpoint(route) : undefined
  const providerId = profile ? 'compatible' : route
  const modelId = name.slice(slash + 1)
  if (!models.getProvider(providerId)) throw new DomainError('UNKNOWN_PROVIDER', { name: providerId })
  const model = models.getModel(providerId, modelId)
  if (!model && providerId === 'compatible') {
    return {
      id: modelId,
      provider: providerId,
      name: profile ? `${profile.name} · ${modelId}` : modelId,
      api: 'openai-completions',
      baseUrl: '',
      reasoning: profile?.reasoning ?? false,
      ...(profile && { requestFields: { body: profile.body, omit: profile.omit } }),
      // Custom endpoints lack standard capability metadata. Send OpenAI requests and surface any rejection to the user.
      input: ['text', 'image'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: profile?.contextWindow ?? 65536,
      maxTokens: profile?.maxTokens ?? 8192,
      compat: {
        supportsStore: false,
        supportsDeveloperRole: false,
        supportsReasoningEffort: profile?.reasoning ?? false,
        maxTokensField: 'max_tokens',
      },
    }
  }
  if (!model) throw new DomainError('MODEL_NOT_FOUND', { name })
  return model
}

export function redactKeys(message: string) {
  for (const { prefix, provider } of providers) {
    const saved = prefix && readProviderKey(provider.id)?.apiKey
    if (saved) message = message.replaceAll(saved, '***')
    const apiKey = prefix && process.env[`${prefix}_API_KEY`]?.trim()
    if (apiKey) message = message.replaceAll(apiKey, '***')
  }
  return redactEndpointKeys(message)
}
export async function saveKey(provider: string, key?: { apiKey: string; baseUrl?: string }) {
  if (!providers.find((p) => p.provider.id === provider)?.prefix) throw new DomainError('API_KEY_UNSUPPORTED')
  if (!key) return setProviderKey(provider)
  const apiKey = key.apiKey.trim()
  if (!apiKey || /\s/.test(apiKey)) throw new DomainError('INVALID_API_KEY')
  const baseUrl = key.baseUrl?.trim().replace(/\/+$/, '') || undefined
  if (provider === 'compatible' && !baseUrl) throw new DomainError('CUSTOM_ENDPOINT_REQUIRED')
  if (baseUrl) {
    const url = URL.canParse(baseUrl) ? new URL(baseUrl) : null
    if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.hash || url.search)
      throw new DomainError('INVALID_API_ENDPOINT')
  }
  return setProviderKey(provider, { apiKey, baseUrl })
}

export function defaultModel() {
  return process.env.NOBOT_MODEL?.trim() || 'openai/gpt-5.4-mini'
}

export async function modelRequest(name: string) {
  const model = resolveModel(name)
  if (name.startsWith('endpoint-')) {
    const connection = endpointKey(name.slice(0, name.indexOf('/')))
    // Pi's OpenAI client requires a key at construction. Anonymous requests omit authorization on the wire.
    return {
      oauth: false,
      apiKey: connection.apiKey || 'unused',
      model: { ...model, baseUrl: connection.baseUrl },
      connection,
    }
  }
  const { oauth, apiKey, baseUrl } = await providerConfig(model.provider)
  if (!oauth && !apiKey) throw new DomainError('MODEL_NOT_CONFIGURED')
  if (model.provider === 'compatible' && !baseUrl) throw new DomainError('MODEL_ENDPOINT_REQUIRED')
  return { oauth, apiKey, connection: undefined, model: apiKey && baseUrl ? { ...model, baseUrl } : model }
}
