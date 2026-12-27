import dns from 'node:dns'
import { once } from 'node:events'
import type { IncomingHttpHeaders, IncomingMessage } from 'node:http'
import http2 from 'node:http2'
import https from 'node:https'
import type { LookupFunction } from 'node:net'
import type { Readable } from 'node:stream'
import tls from 'node:tls'
import { maxUploadBytes } from '../../shared/images.ts'
import { DomainError } from '../i18n/index.ts'
import { addressSelector, type Destination, type ImportPolicy, isAllowedHost, providerHosts } from './policy.ts'

type Options = {
  method?: 'POST'
  headers?: Record<string, string>
  body?: string
  destination?: Destination
}
export type RemoteFetch = (url: URL, options?: Options) => Promise<{ bytes: Buffer; type: string }>

const redirects = new Set([301, 302, 303, 307, 308])
const allowedHeaders = new Set(['accept', 'content-type', 'user-agent', 'origin', 'referer'])

// Validate the exact DNS answers passed to the socket. Never perform a second lookup after checking.
export function checkedLookup(hosts: readonly string[], select: ReturnType<typeof addressSelector>): LookupFunction {
  return (host, options, done) => {
    dns.lookup(host, { all: true }, (error, records) => {
      if (error || !records[0]) return done(new DomainError('REMOTE_FETCH_FAILED'), [])
      const routes = select(host, hosts, records)
      if (!routes[0]) return done(new DomainError('REMOTE_HOST_BLOCKED'), [])
      if (options.all) done(null, routes)
      else done(null, routes[0].address, routes[0].family)
    })
  }
}

async function read(response: Readable, headers: IncomingHttpHeaders, status?: number) {
  if (status !== 200) {
    const location = headers.location
    if (!status || !redirects.has(status) || !location) throw new DomainError('REMOTE_FETCH_FAILED')
    return { status, location }
  }
  if (Number(headers['content-length']) > maxUploadBytes) throw new DomainError('REMOTE_FILE_TOO_LARGE')
  let size = 0
  const chunks: Buffer[] = []
  for await (const chunk of response) {
    size += chunk.length
    if (size > maxUploadBytes) throw new DomainError('REMOTE_FILE_TOO_LARGE')
    chunks.push(chunk)
  }
  if (!size) throw new DomainError('REMOTE_FETCH_FAILED')
  return {
    bytes: Buffer.concat(chunks, size),
    type: headers['content-type']?.split(';')[0]?.trim().toLowerCase() ?? '',
  }
}

// Negotiate once and hand off the validated socket to the selected protocol, without re-resolving the host.
async function transfer(url: URL, signal: AbortSignal, lookup: LookupFunction, options: Options) {
  const socket = tls.connect({
    host: url.hostname,
    servername: url.hostname,
    port: 443,
    lookup,
    rejectUnauthorized: true,
    ALPNProtocols: ['h2', 'http/1.1'],
  })
  let session: http2.ClientHttp2Session | undefined
  const createConnection = () => socket
  const headers = { 'User-Agent': 'NoBot/1.0', 'Accept-Encoding': 'identity', ...options.headers }
  try {
    await once(socket, 'secureConnect', { signal })
    if (socket.alpnProtocol === 'h2') {
      session = http2.connect(url.origin, { createConnection, settings: { enablePush: false } })
      const stream = session.request(
        {
          ...headers,
          ':method': options.method ?? 'GET',
          ':path': url.pathname + url.search,
        },
        { signal, endStream: options.body === undefined },
      )
      session.on('error', (error) => stream.destroy(error))
      if (options.body !== undefined) stream.end(options.body)
      // The request owns cancellation. Keep the error listener until stream close, including during abort.
      const response = await new Promise<http2.IncomingHttpHeaders>((resolve, reject) => {
        stream.once('response', resolve)
        stream.on('error', reject)
        stream.once('close', reject)
      })
      return await read(stream, response, Number(response[':status']))
    }
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      const request = https.request(url, { createConnection, method: options.method, headers, signal }, resolve)
      request.on('error', reject)
      request.end(options.body)
    })
    return await read(response, response.headers, response.statusCode)
  } finally {
    if (session) session.destroy()
    else socket.destroy()
  }
}

export function createRemoteFetch(signal: AbortSignal, policy: ImportPolicy): RemoteFetch {
  const select = addressSelector(policy)
  return async (url, { method, headers, body, destination } = {}) => {
    const hosts = destination ? providerHosts[destination] : policy.direct
    try {
      if (headers && Object.keys(headers).some((name) => !allowedHeaders.has(name.toLowerCase())))
        throw new DomainError('REMOTE_HOST_BLOCKED')
      for (let hop = 0; ; hop++) {
        signal.throwIfAborted()
        if (
          url.protocol !== 'https:' ||
          url.port ||
          url.username ||
          url.password ||
          !isAllowedHost(url.hostname, hosts)
        )
          throw new DomainError('REMOTE_HOST_BLOCKED')
        const result = await transfer(url, signal, checkedLookup(hosts, select), { method, headers, body })
        signal.throwIfAborted()
        if (result.bytes) return result
        const { status, location } = result
        if (hop >= 5) throw new DomainError('REMOTE_REDIRECT_LIMIT')
        const next = new URL(location, url)
        if (status !== 307 && status !== 308) {
          method = undefined
          body = undefined
          headers = undefined
        } else if (url.origin !== next.origin) {
          if (body !== undefined) throw new DomainError('REMOTE_HOST_BLOCKED')
          headers = undefined
        }
        url = next
      }
    } catch (error) {
      signal.throwIfAborted()
      // HTTP and DNS errors can include private URLs, signed query parameters or system paths.
      if (error instanceof DomainError) throw error
      throw new DomainError('REMOTE_FETCH_FAILED')
    }
  }
}
