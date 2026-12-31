import { request as http } from 'node:http'
import { request as https } from 'node:https'
import { Readable } from 'node:stream'
import { DomainError } from '../i18n/index.ts'
import { addressSelector, isAllowedHost } from '../imports/policy.ts'
import { checkedLookup } from '../imports/transport.ts'

// Map transport failures before the SDK flattens their causes. Never expose hostnames or raw messages.
export function connectionFailure(error: unknown, depth = 0): DomainError | undefined {
  if (!(error instanceof Error) || depth > 4) return
  if (error instanceof DomainError) return error
  const code = 'code' in error ? error.code : undefined
  switch (code) {
    case 'ENOTFOUND':
    case 'EAI_AGAIN':
      return new DomainError('MODEL_DNS_FAILED')
    case 'ECONNREFUSED':
      return new DomainError('MODEL_CONNECTION_REFUSED')
    case 'ENETUNREACH':
    case 'EHOSTUNREACH':
      return new DomainError('MODEL_NETWORK_UNREACHABLE')
    case 'UND_ERR_CONNECT_TIMEOUT':
      return new DomainError('MODEL_CONNECT_TIMEOUT')
    case 'ETIMEDOUT':
    case 'UND_ERR_HEADERS_TIMEOUT':
    case 'UND_ERR_BODY_TIMEOUT':
      return new DomainError('MODEL_TRANSPORT_TIMEOUT')
    case 'UND_ERR_SOCKET':
    case 'EPIPE':
    case 'ECONNRESET':
      return new DomainError('MODEL_CONNECTION_CLOSED')
  }
  if (
    typeof code === 'string' &&
    /^(?:CERT_|ERR_TLS_|ERR_SSL_|UNABLE_TO_VERIFY_|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN)/.test(code)
  )
    return new DomainError('MODEL_TLS_FAILED')
  return connectionFailure(error.cause, depth + 1)
}

// Only the administrator may choose a destination on the server's own network.
// Published connections are fixed by the administrator, never constructed from a member's URL.
export function validateEndpoint(value: string, restricted: boolean, allowHttp = false) {
  if (!restricted) return
  const url = URL.parse(value)
  if (
    !url ||
    (url.protocol !== 'https:' && !(allowHttp && url.protocol === 'http:')) ||
    url.username ||
    url.password ||
    !isAllowedHost(url.hostname, [url.hostname])
  )
    throw new DomainError('PRIVATE_ENDPOINT_FORBIDDEN')
}

// Validate the actual socket lookup, not just an earlier DNS answer. Do not follow redirects.
export async function publicFetch(input: Parameters<typeof fetch>[0], init?: RequestInit, allowHttp = false) {
  const req = new Request(input, init)
  validateEndpoint(req.url, true, allowHttp)
  const url = new URL(req.url)
  const request = url.protocol === 'http:' ? http : https
  const headers = new Headers(req.headers)
  for (const key of ['host', 'connection', 'proxy-authorization', 'transfer-encoding', 'content-length'])
    headers.delete(key)
  headers.set('accept-encoding', 'identity')
  const body = req.body ? Buffer.from(await req.arrayBuffer()) : undefined
  return new Promise<Response>((resolve, reject) => {
    const client = request(
      url,
      {
        method: req.method,
        headers: Object.fromEntries(headers),
        agent: false,
        signal: req.signal,
        lookup: checkedLookup([], addressSelector({ direct: [], pool: undefined })),
      },
      (res) => {
        const status = res.statusCode ?? 0
        if (
          status < 200 ||
          status >= 600 ||
          (status >= 300 && status < 400) ||
          (res.headers['content-encoding'] && res.headers['content-encoding'] !== 'identity')
        ) {
          res.destroy()
          reject(new DomainError('REMOTE_FETCH_FAILED'))
          return
        }
        const received = new Headers()
        for (const [name, value] of Object.entries(res.headers)) {
          if (value) received.set(name, Array.isArray(value) ? value.join(', ') : value)
        }
        const empty = status === 204 || status === 205 || req.method === 'HEAD'
        if (empty) res.resume()
        resolve(
          new Response(empty ? null : (Readable.toWeb(res) as ReadableStream<Uint8Array>), {
            status,
            headers: received,
          }),
        )
      },
    )
    client.on('error', reject)
    client.end(body)
  })
}
