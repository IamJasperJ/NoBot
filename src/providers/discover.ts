import { z } from 'zod'
import { DomainError } from '../i18n/index.ts'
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

// Read only the selected connection. Keep its address, credentials and raw response on the server.
export async function discoverModels(catalog: ModelCatalog, id: string, parent: AbortSignal) {
  if (!id.startsWith('endpoint-') && id !== 'compatible') throw new DomainError('MODEL_LIST_UNAVAILABLE')
  const connection = id === 'compatible' ? undefined : catalog.endpoints.endpointKey(id)
  const { apiKey, baseUrl } = connection ?? (await catalog.providerConfig(id))
  if (!baseUrl || (!connection && !apiKey)) throw new DomainError('MODEL_NOT_CONFIGURED')
  const secrets = protectedValues([apiKey ?? '', ...Object.values(connection?.headers ?? {})])
  const timeout = AbortSignal.timeout(12000)
  try {
    const send = catalog.restricted ? publicFetch : fetch
    const response = await send(`${baseUrl.replace(/\/+$/, '')}/models`, {
      headers: {
        ...(apiKey && { Authorization: `Bearer ${apiKey}` }),
        Accept: 'application/json',
        ...connection?.headers,
      },
      signal: AbortSignal.any([parent, timeout]),
      redirect: 'error',
    })
    const models = await readList(response)
    const names = new Set<string>()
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
      names.add(name)
    }
    if (!names.size) throw new DomainError('MODEL_LIST_FORMAT')
    return [...names].sort()
  } catch (error) {
    if (error instanceof DomainError) throw error
    if (timeout.aborted) throw new DomainError('MODEL_LIST_TIMEOUT')
    throw new DomainError(error instanceof SyntaxError ? 'MODEL_LIST_FORMAT' : 'MODEL_LIST_REQUEST')
  }
}
