import { type Api, createModels, createProvider, envApiKeyAuth, type Model } from '@earendil-works/pi-ai'
import { openAICompletionsApi } from '@earendil-works/pi-ai/compat'
import { anthropicProvider } from '@earendil-works/pi-ai/providers/anthropic'
import { deepseekProvider } from '@earendil-works/pi-ai/providers/deepseek'
import { googleProvider } from '@earendil-works/pi-ai/providers/google'
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai'
import { openaiCodexProvider } from '@earendil-works/pi-ai/providers/openai-codex'
import {
  endpointBase,
  type GenerationTimeouts,
  type ModelCapacity,
  type ModelCompatibility,
  type ModelInfo,
  providerAddress,
  type RequestFields,
} from '../../shared/endpoints.ts'
import { DomainError } from '../i18n/index.ts'
import { compatibleCapacity, modelInfo } from './capabilities.ts'
import { endpointProtocol, modelCompatibility, outputCaps } from './compatibility.ts'
import { localVault, type Vault } from './credentials.ts'
import { createEndpoints } from './endpoints.ts'
import { publicFetch, validateEndpoint } from './network.ts'
import type { SharedModels } from './shared.ts'

// Restore Node's default TLS certificate checks before sending credentials.
if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') delete process.env.NODE_TLS_REJECT_UNAUTHORIZED

export const defaultModel = 'openai/gpt-5.4-mini'

export function supportsLogin(id: string) {
  return id === 'openai' || id === 'openai-codex'
}

// Split only at the first slash because model IDs can contain slashes.
export type ResolvedModel = Model<Api> &
  ModelCapacity & {
    connectionProtocol?: ModelCompatibility['protocol']
    calibrationRevision?: number
    timeouts?: GenerationTimeouts
    requestFields?: RequestFields
    published?: boolean
    capacityInfo?: ModelInfo
    compatibility?: ModelCompatibility
  }

export type ModelCatalog = ReturnType<typeof createCatalog>
export function createCatalog(
  vault: Vault,
  options: {
    restricted?: boolean
    shared?: Pick<SharedModels, 'lookup' | 'connection' | 'list'>
    userId?: string
  } = {},
) {
  const { restricted = false, shared, userId } = options
  const { credentials, readProviderKey, setProviderKey } = vault
  const endpoints = createEndpoints(vault, restricted)
  const { endpoint, endpointKey, redactEndpointKeys } = endpoints
  const compatible = createProvider<'openai-completions'>({
    id: 'compatible',
    name: 'OpenAI Compatible',
    models: [],
    // Pi resolves even explicit request keys through this handler. No environment names are allowed.
    auth: { apiKey: envApiKeyAuth('API key', []) },
    api: openAICompletionsApi(),
  })

  const providers = [
    openaiProvider(),
    openaiCodexProvider(),
    anthropicProvider(),
    googleProvider(),
    deepseekProvider(),
    compatible,
  ]

  const models = createModels({
    credentials,
    identity: { client: 'nobot' },
    // Pass the API key explicitly so a concurrent OAuth logout cannot switch billing to an environment key.
    authContext: { env: async () => undefined, fileExists: async () => false },
  })
  for (const provider of providers) {
    models.setProvider(provider)
  }

  function supportsKey(id: string) {
    return id !== 'openai-codex' && providers.some((provider) => provider.id === id)
  }

  async function providerConfig(id: string) {
    if (!models.getProvider(id)) throw new DomainError('UNKNOWN_PROVIDER', { name: id })

    // OAuth always uses the official endpoint. Local keys stay bound to their saved endpoint.
    const oauth = supportsLogin(id) && (await models.checkAuth(id))?.type === 'oauth'
    const local = !oauth && supportsKey(id) ? readProviderKey(id) : undefined
    const source: 'oauth' | 'local' | 'none' = oauth ? 'oauth' : local ? 'local' : 'none'
    return { oauth, apiKey: local?.apiKey, baseUrl: local?.baseUrl, source }
  }

  // Expose the model catalog and login status without returning credentials.
  async function listProviders() {
    return Promise.all(
      models.getProviders().map(async ({ id, name }) => {
        const { oauth, apiKey, source, baseUrl } = await providerConfig(id)
        return {
          id,
          name,
          oauth,
          source,
          configured: oauth || Boolean(apiKey && (id !== 'compatible' || baseUrl)),
          supportsLogin: supportsLogin(id),
          supportsKey: supportsKey(id),
          endpoint: baseUrl,
          models: listModels(id),
        }
      }),
    )
  }

  function listModels(provider: string) {
    return models.getModels(provider).map(({ id, name }) => ({ id: `${provider}/${id}`, name }))
  }

  function resolveModel(name: string): ResolvedModel {
    const slash = name.indexOf('/')
    if (slash < 1 || slash === name.length - 1) {
      throw new DomainError('INVALID_MODEL_NAME')
    }

    const route = name.slice(0, slash)
    // Route by connection ID so renaming a connection cannot change Pi's adapter or the remote model ID.
    const publication = route === 'shared' ? shared?.lookup(name.slice(slash + 1)) : undefined
    if (route === 'shared' && !publication) throw new DomainError('SHARED_MODEL_UNAVAILABLE')
    const profile = publication?.profile ?? (route.startsWith('endpoint-') ? endpoint(route) : undefined)
    const providerId = profile ? 'compatible' : route
    const modelId = publication?.model ?? name.slice(slash + 1)
    if (!models.getProvider(providerId)) throw new DomainError('UNKNOWN_PROVIDER', { name: providerId })
    const model = models.getModel(providerId, modelId)
    if (!model && providerId === 'compatible') {
      const info = publication ? publication.info : modelInfo(vault, route, modelId)
      const connectionProtocol = endpointProtocol(profile?.baseUrl ?? vault.providerAddress(route), profile?.protocol)
      const compatibility = modelCompatibility(modelId, info, connectionProtocol)
      // An unchecked legacy checkbox meant no declaration. Only the effective model policy can disable effort.
      const reasoning = compatibility.efforts
        ? compatibility.efforts.length > 0
        : !!profile?.reasoning || info.manual?.efforts === 'preserve' || info.reported?.efforts === 'preserve'
      return {
        id: modelId,
        provider: providerId,
        name: publication?.name ?? (profile ? `${profile.name} · ${modelId}` : modelId),
        api: 'openai-completions',
        baseUrl: '',
        reasoning,
        ...(profile && {
          requestFields: { body: profile.body, omit: profile.omit },
          published: !!publication,
          timeouts: profile.timeouts,
          calibrationRevision: info.manual?.calibrate ? profile.revision : undefined,
        }),
        ...(!publication && { capacityInfo: info }),
        input: compatibility.input === 'text' ? ['text'] : ['text', 'image'],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        ...compatibleCapacity(profile, info, !!publication),
        connectionProtocol,
        compatibility,
        outputCaps: info.manual?.maxTokens ? undefined : outputCaps(modelId),
        compat: {
          supportsStore: false,
          supportsDeveloperRole: false,
          // The compatible transport owns reasoning fields. Avoid a second, URL-inferred dialect.
          thinkingFormat: 'openai',
          supportsReasoningEffort: reasoning,
          maxTokensField: compatibility.tokenField,
          requiresThinkingAsText: false,
          requiresReasoningContentOnAssistantMessages: compatibility.protocol === 'deepseek',
        },
      }
    }
    if (!model) throw new DomainError('MODEL_NOT_FOUND', { name })
    const protocol = model.provider === 'deepseek' && model.api === 'openai-completions' ? 'deepseek' : 'native'
    return { ...model, compatibility: modelCompatibility(model.id, {}, protocol), outputCaps: outputCaps(model.id) }
  }

  function redactKeys(message: string) {
    for (const { id } of providers) {
      const saved = readProviderKey(id)?.apiKey
      if (saved) message = message.replaceAll(saved, '***')
    }
    return redactEndpointKeys(message)
  }
  async function saveKey(provider: string, key?: { apiKey: string; baseUrl?: string }) {
    if (!supportsKey(provider)) throw new DomainError('API_KEY_UNSUPPORTED')
    if (!key) return setProviderKey(provider)
    const apiKey = key.apiKey.trim()
    if (!apiKey || /\s/.test(apiKey)) throw new DomainError('INVALID_API_KEY')
    const address = key.baseUrl?.trim()
    if (provider === 'compatible' && !address) throw new DomainError('CUSTOM_ENDPOINT_REQUIRED')
    let baseUrl: string | undefined
    if (address) {
      const base =
        provider === 'compatible'
          ? endpointBase(address, vault.providerAddress(provider))
          : providerAddress(address)?.href.replace(/\/+$/, '')
      if (!base) throw new DomainError('INVALID_API_ENDPOINT')
      validateEndpoint(base, restricted)
      baseUrl = base
    }
    return setProviderKey(provider, { apiKey, baseUrl })
  }

  async function modelRequest(name: string) {
    const model = resolveModel(name)
    if (name.startsWith('endpoint-') || name.startsWith('shared/')) {
      const published = name.startsWith('shared/')
      const connection = published ? shared?.connection(name.slice(7)) : endpointKey(name.slice(0, name.indexOf('/')))
      if (!connection) throw new DomainError('SHARED_MODEL_UNAVAILABLE')
      // Pi's OpenAI client requires a key at construction. Anonymous requests omit authorization on the wire.
      return {
        oauth: false,
        apiKey: connection.apiKey || 'unused',
        model: { ...model, baseUrl: connection.baseUrl },
        connection,
        transport: restricted && !published ? publicFetch : undefined,
      }
    }
    const { oauth, apiKey, baseUrl } = await providerConfig(model.provider)
    if (!oauth && !apiKey) throw new DomainError('MODEL_NOT_CONFIGURED')
    if (model.provider === 'compatible' && !baseUrl) throw new DomainError('MODEL_ENDPOINT_REQUIRED')
    return {
      oauth,
      apiKey,
      connection: undefined,
      transport: restricted && baseUrl ? publicFetch : undefined,
      model: apiKey && baseUrl ? { ...model, baseUrl } : model,
    }
  }

  return {
    vault,
    endpoints,
    models,
    userId,
    restricted,
    shared,
    listProviders,
    listModels,
    providerConfig,
    modelRequest,
    resolveModel,
    saveKey,
    redactKeys,
  }
}

// The local SDK uses a standalone catalog. Server workspaces always receive an explicit account catalog.
export const localCatalog = createCatalog(localVault)
export const { models, listProviders, listModels, providerConfig, modelRequest, resolveModel, saveKey, redactKeys } =
  localCatalog
