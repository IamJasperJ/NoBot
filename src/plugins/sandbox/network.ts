import { z } from 'zod'
import type { PluginManifest } from '../../../shared/plugins.ts'
import { DomainError } from '../../i18n/index.ts'
import { publicFetch } from '../../providers/network.ts'
import type { PluginContext } from '../instance.ts'

const request = z.strictObject({
  key: z.string().max(64),
  url: z.string().min(1).max(4096),
  body: z
    .string()
    .max(8 * 1024 * 1024)
    .optional(),
  binary: z.boolean().optional(),
  timeout: z.number().int().min(1).max(600000).optional(),
})
const limit = 12 * 1024 * 1024
export async function pluginRequest(
  manifest: PluginManifest,
  context: Pick<PluginContext, 'config' | 'secret'>,
  admin: boolean,
  args: unknown,
  signal: AbortSignal,
) {
  const { key, url, body, binary, timeout } = request.parse(args)
  signal = AbortSignal.any([signal, AbortSignal.timeout(timeout ?? 60000)])
  const field = manifest.settings.find((f) => f.key === key)
  if (field?.type !== 'secret' || !field.urlKey) throw new DomainError('PLUGIN_CAPABILITY_DENIED')
  const configured = URL.parse(String(context.config[field.urlKey] ?? ''))
  const target = URL.parse(url)
  if (
    !configured ||
    !target ||
    !['http:', 'https:'].includes(configured.protocol) ||
    target.origin !== configured.origin ||
    configured.username ||
    configured.password ||
    target.username ||
    target.password ||
    target.hash
  )
    throw new DomainError('PLUGIN_CAPABILITY_DENIED')
  const secret = context.secret(key)
  if (
    secret &&
    !field.allowHttp &&
    target.protocol !== 'https:' &&
    !['localhost', '127.0.0.1', '[::1]'].includes(target.hostname)
  )
    throw new DomainError('PLUGIN_CAPABILITY_DENIED')
  const options: RequestInit = {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      ...(body !== undefined && { 'Content-Type': 'application/json' }),
      ...(secret && { Authorization: `Bearer ${secret}` }),
    },
    body,
    signal,
    redirect: 'error',
  }
  const response = admin ? await fetch(url, options) : await publicFetch(url, options, field.allowHttp)
  if (!response.ok || !response.body || Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel()
    if (response.ok) throw new DomainError('PLUGIN_RESOURCE_FAILED')
    return { status: response.status }
  }
  const parts: Uint8Array[] = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.byteLength
    if (size > limit) throw new DomainError('PLUGIN_RESOURCE_FAILED')
    parts.push(chunk)
  }
  const bytes = Buffer.concat(parts, size)
  return { status: response.status, body: bytes.toString(binary ? 'base64' : 'utf8') }
}
