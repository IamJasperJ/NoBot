import { z } from 'zod'
import { effortLevels, type ModelSettings, tokenEncodings } from '../../shared/endpoints.ts'
import { Conflict, DomainError } from '../i18n/index.ts'
import { replaceListings } from './capabilities.ts'
import { outputKeys } from './compatibility.ts'
import { protectedValues } from './endpoints.ts'
import type { ModelCatalog } from './models.ts'
import { publicFetch } from './network.ts'

const modelList = z.object({ data: z.array(z.unknown()) })
const byteLimit = 2 * 1024 * 1024

async function readList(response: Response) {
  if (!response.ok || !response.body || Number(response.headers.get('content-length')) > byteLimit) {
    await response.body?.cancel()
    if (response.status === 401 || response.status === 403) throw new DomainError('MODEL_LIST_AUTH')
    if (response.status === 404 || response.status === 405 || !response.body) throw new DomainError('MODEL_LIST_FORMAT')
    if (!response.ok) throw new DomainError('MODEL_LIST_REQUEST')
    throw new DomainError('MODEL_LIST_LARGE')
  }
  let size = 0
  const chunks: Uint8Array[] = []
  for await (const chunk of response.body) {
    size += chunk.byteLength
    if (size > byteLimit) throw new DomainError('MODEL_LIST_LARGE')
    chunks.push(chunk)
  }
  const parsed = modelList.safeParse(JSON.parse(Buffer.concat(chunks).toString('utf8')))
  if (!parsed.success) throw new DomainError('MODEL_LIST_FORMAT')
  return parsed.data.data
}

// Accept only bounded, explicit capability declarations. Never persist the provider's raw model object.
function describe(item: object): ModelSettings {
  const value = (record: object, keys: readonly string[], min: number, max: number) => {
    for (const key of keys) {
      const n = Reflect.get(record, key)
      if (typeof n === 'number' && Number.isSafeInteger(n) && n >= min && n <= max) return n
    }
  }
  const top =
    'top_provider' in item && item.top_provider && typeof item.top_provider === 'object' ? item.top_provider : {}
  const contextWindow =
    value(
      item,
      ['context_length', 'context_window', 'max_model_len', 'max_context_length', 'contextWindow'],
      256,
      10_000_000,
    ) ?? value(top, ['context_length'], 256, 10_000_000)
  const maxTokens = value(item, outputKeys, 1, 1_000_000) ?? value(top, outputKeys, 1, 1_000_000)
  const tokenizer = Reflect.get(item, 'tokenizer')
  const prefill = Reflect.get(item, 'supports_assistant_prefill')
  const field = (key: string, name: string): unknown => {
    const nested = Reflect.get(item, key)
    return nested && typeof nested === 'object' ? Reflect.get(nested, name) : undefined
  }
  const modalities = Reflect.get(item, 'input_modalities') ?? field('architecture', 'input_modalities')
  const inputs = Array.isArray(modalities) && modalities.length <= 32 ? modalities : []
  const supported = Reflect.get(item, 'supported_parameters')
  const params = Array.isArray(supported) && supported.length <= 256 ? supported : []
  const hasTokens = params.includes('max_tokens')
  const hasCompletion = params.includes('max_completion_tokens')
  const choices =
    Reflect.get(item, 'supported_reasoning_efforts') ??
    field('reasoning', 'supported_efforts') ??
    field('metadata', 'supported_reasoning_efforts') ??
    field('thinking', 'levels')
  const efforts = Array.isArray(choices) && choices.length <= 32 ? effortLevels.filter((v) => choices.includes(v)) : []
  const reasoning = Reflect.get(item, 'supports_reasoning')
  const reasoningBudget = field('reasoning', 'supports_max_tokens') === true && reasoning !== false
  return {
    contextWindow,
    maxTokens,
    encoding: tokenEncodings.find((x) => x === tokenizer),
    ...(typeof prefill === 'boolean' && { lastAssistant: prefill ? 'preserve' : 'user' }),
    ...(inputs.includes('text') && { input: inputs.includes('image') ? 'image' : 'text' }),
    ...(hasTokens !== hasCompletion && { tokenField: hasCompletion ? 'max_completion_tokens' : 'max_tokens' }),
    ...(reasoningBudget && { reasoningBudget }),
    efforts:
      reasoning === false
        ? []
        : efforts.length
          ? efforts
          : reasoning === true || reasoningBudget || params.includes('reasoning_effort') || params.includes('reasoning')
            ? 'preserve'
            : undefined,
  }
}

// Read only the selected connection. Keep its address, credentials and raw response on the server.
export async function discoverModels(catalog: ModelCatalog, id: string, parent: AbortSignal) {
  if (!id.startsWith('endpoint-') && id !== 'compatible') throw new DomainError('MODEL_LIST_UNAVAILABLE')
  const revision = id === 'compatible' ? undefined : catalog.endpoints.endpoint(id).revision
  const connection = id === 'compatible' ? undefined : catalog.endpoints.endpointKey(id)
  const { apiKey, baseUrl } = connection ?? (await catalog.providerConfig(id))
  if (!baseUrl || (!connection && !apiKey)) throw new DomainError('MODEL_NOT_CONFIGURED')
  const secrets = protectedValues([apiKey ?? '', ...Object.values(connection?.headers ?? {})])
  const timeout = AbortSignal.timeout(12000)
  try {
    const send = catalog.restricted ? publicFetch : fetch
    const response = await send(`${baseUrl}/models`, {
      headers: {
        ...(apiKey && { Authorization: `Bearer ${apiKey}` }),
        Accept: 'application/json',
        ...connection?.headers,
      },
      signal: AbortSignal.any([parent, timeout]),
      redirect: 'error',
    })
    const models = await readList(response)
    const names = new Map<string, ModelSettings>()
    for (const item of models) {
      if (!item || typeof item !== 'object' || !('id' in item) || typeof item.id !== 'string') continue
      const name = item.id
      if (
        !name ||
        name.length + id.length + 1 > 200 ||
        /[\s\p{Cc}]/u.test(name) ||
        secrets.some((s) => name === s || (s.length >= 8 && name.includes(s)))
      )
        continue
      if (!names.has(name)) names.set(name, describe(item))
    }
    if (!names.size) throw new DomainError('MODEL_LIST_FORMAT')
    // Replace only this connection's snapshot. A late response must not follow a credential change.
    await catalog.vault.write(parent, (db) => {
      if (revision !== undefined) {
        if (catalog.endpoints.endpoint(id).revision !== revision) throw new Conflict('ENDPOINT_CONFLICT')
      } else {
        const saved = catalog.vault.readProviderKey(id)
        if (!saved || saved.baseUrl !== baseUrl || saved.apiKey !== apiKey) throw new Conflict('ENDPOINT_CONFLICT')
      }
      replaceListings(db, id, names)
    })
    return [...names.keys()].sort()
  } catch (error) {
    if (error instanceof DomainError) throw error
    if (timeout.aborted) throw new DomainError('MODEL_LIST_TIMEOUT')
    throw new DomainError(error instanceof SyntaxError ? 'MODEL_LIST_FORMAT' : 'MODEL_LIST_REQUEST')
  }
}
