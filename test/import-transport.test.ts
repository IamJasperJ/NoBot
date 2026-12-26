import assert from 'node:assert/strict'
import dns from 'node:dns'
import { EventEmitter } from 'node:events'
import http2 from 'node:http2'
import https from 'node:https'
import { isIP } from 'node:net'
import os from 'node:os'
import { PassThrough, Readable } from 'node:stream'
import { type TestContext, test } from 'node:test'
import tls from 'node:tls'
import { maxUploadBytes } from '../shared/images.ts'
import { addressSelector, importPolicy, isAllowedHost } from '../src/imports/policy.ts'
import { createDownloader } from '../src/imports/remote.ts'
import { createRemoteFetch } from '../src/imports/transport.ts'

const url = new URL('https://cards.example/a.png')
const blocked = { code: 'REMOTE_HOST_BLOCKED' }

type Reply = { statusCode?: number; headers?: Record<string, string>; chunks?: Buffer[]; addresses?: string[] }

// Use the actual lookup passed to each socket, with a separate set of DNS answers for every hop.
function setup(t: TestContext, replies: Reply[]) {
  t.mock.method(os, 'networkInterfaces', () => ({}))
  const calls: { url: URL; options: https.RequestOptions; body?: string }[] = []
  const routes: string[][] = []
  let lookups = 0
  t.mock.method(
    dns,
    'lookup',
    (_host: string, _opts: unknown, callback: (err: null, records: dns.LookupAddress[]) => void) => {
      const addresses = replies[lookups++]?.addresses ?? ['1.1.1.1', '2606:4700:4700::1111']
      callback(
        null,
        addresses.map((address) => ({ address, family: isIP(address) })),
      )
    },
  )
  const sockets: tls.ConnectionOptions[] = []
  t.mock.method(tls, 'connect', (options: tls.ConnectionOptions) => {
    sockets.push(options)
    const socket = Object.assign(new PassThrough(), { alpnProtocol: 'http/1.1' })
    queueMicrotask(() =>
      options.lookup!(options.host!, { all: true }, (error, records) => {
        if (error) return socket.emit('error', error)
        routes.push(Array.isArray(records) ? records.map((r) => r.address) : [records])
        socket.emit('secureConnect')
      }),
    )
    return socket
  })
  t.mock.method(https, 'request', (url: URL, options: https.RequestOptions, receive: (response: Readable) => void) => {
    const { statusCode = 200, headers = {}, chunks = [Buffer.from('ok')] } = replies[lookups - 1]!
    return {
      on() {
        receive(Object.assign(Readable.from(chunks), { statusCode, headers }))
      },
      end(body?: string) {
        calls.push({ url, options, body })
      },
    }
  })
  const controller = new AbortController()
  return {
    sockets,
    calls,
    controller,
    routes,
    download: createRemoteFetch(controller.signal, importPolicy({ NOBOT_IMPORT_DOMAINS: 'cards.example,cdn.example' })),
  }
}

test('Remote imports require HTTPS, exact or explicit wildcard hosts and anonymous requests', async (t) => {
  const { download, calls } = setup(t, [])
  assert.ok(isAllowedHost('a.cdn.example', ['*.CDN.example']))
  assert.ok(!isAllowedHost('cdn.example', ['*.cdn.example']))
  assert.ok(!isAllowedHost('notcdn.example', ['*.cdn.example']))
  assert.ok(!isAllowedHost('cdn.example', ['*.example']))
  assert.ok(!isAllowedHost('localhost', ['localhost']))
  for (const s of [
    'http://cards.example',
    'https://cards.example:81',
    'https://me@cards.example',
    'https://cards.example.invalid',
    'https://127.0.0.1',
    'https://[::1]',
  ]) {
    await assert.rejects(download(new URL(s)), blocked)
  }
  await assert.rejects(download(url, { headers: { authorization: 'secret' } }), blocked)
  await assert.rejects(download(url, { destination: 'chub' }), blocked)
  assert.equal(calls.length, 0)
})

test('Remote imports reject private, mapped and reserved DNS answers even after a redirect', async (t) => {
  const addresses = [
    '0.0.0.0',
    '10.1.2.3',
    '100.64.0.5',
    '172.17.1.1',
    '192.168.1.1',
    '127.0.0.1',
    '169.254.169.254',
    '::1',
    '::ffff:127.0.0.1',
    '64:ff9b::a00:1',
    'fe80::1',
    'fc00::1',
    '2002::1',
    '2001:db8::1',
  ]
  const { download, sockets } = setup(t, [
    { statusCode: 302, headers: { location: '/next' } },
    ...addresses.map((address) => ({ addresses: [address] })),
  ])
  for (const _address of addresses) await assert.rejects(download(url), blocked)
  assert.equal(sockets.length, addresses.length + 1)
})

test('An opted-in local tunnel accepts only exact trusted HTTPS names and prefers public DNS', async (t) => {
  const fake = { addresses: ['198.18.1.2', '2001:2::12', 'fd00::1'] }
  const { controller, download, routes, sockets } = setup(t, [
    fake,
    fake,
    { addresses: [...fake.addresses, '1.1.1.1', '10.1.2.3'] },
    { addresses: ['198.18.0.1', '127.0.0.1', '192.168.1.1', '169.254.169.254'] },
    { statusCode: 302, headers: { location: 'https://sub.cards.example/other' } },
    fake,
    fake,
  ])
  await assert.rejects(download(url), blocked)
  const tun = t.mock.method(os, 'networkInterfaces', () => ({
    adapter: [{ family: 'IPv4', internal: false, address: '198.18.0.1', cidr: '198.18.0.1/30' }],
  }))
  const policy = importPolicy({
    NOBOT_IMPORT_DOMAINS: 'cards.example, *.cards.example',
    NOBOT_IMPORT_FAKE_IP_CIDR: '198.18.0.0/15',
  })
  const get = createRemoteFetch(controller.signal, policy)
  await get(url)
  assert.equal(sockets[1]?.rejectUnauthorized, true)
  await get(url)
  assert.deepEqual(routes, [['198.18.1.2'], ['1.1.1.1']])
  await assert.rejects(get(url), blocked)
  await assert.rejects(get(url), blocked)
  await assert.rejects(get(new URL('https://unknown.example')), blocked)
  await assert.rejects(get(new URL('https://198.18.1.2')), blocked)
  tun.mock.mockImplementation(() => ({}))
  await assert.rejects(createRemoteFetch(controller.signal, policy)(url), blocked)
})

test('Redirects stay on approved hosts, omit POST content across origins and have a finite limit', async (t) => {
  const loop = { statusCode: 302, headers: { location: '/loop' } }
  const external = { statusCode: 303, headers: { location: 'https://cdn.example/image' } }
  const { download, calls, controller } = setup(t, [
    external,
    { headers: { 'content-type': 'image/png; charset=binary' } },
    { statusCode: 302, headers: { location: 'https://other.example' } },
    { ...external, statusCode: 307 },
    ...Array(6).fill(loop),
  ])
  const options = { method: 'POST' as const, body: 'demo', headers: { 'Content-Type': 'application/json' } }
  const result = await download(url, options)
  assert.equal(result.type, 'image/png')
  assert.equal(result.bytes.toString(), 'ok')
  assert.equal(calls[0]?.body, 'demo')
  assert.equal(calls[1]?.url.hostname, 'cdn.example')
  assert.equal(calls[1]?.body, undefined)
  assert.equal(calls[1]?.options.method, undefined)
  assert.deepEqual(calls[1]?.options.headers, { 'User-Agent': 'NoBot/1.0', 'Accept-Encoding': 'identity' })
  assert.equal(calls[1]?.options.signal, controller.signal)
  assert.equal(typeof calls[1]?.options.createConnection, 'function')
  await assert.rejects(download(url), blocked)
  await assert.rejects(download(url, options), blocked)
  await assert.rejects(download(url), { code: 'REMOTE_REDIRECT_LIMIT' })
  assert.equal(calls.length, 10)
})

test('Remote imports enforce declared and streamed size, discard response errors and respect cancellation', async (t) => {
  const { download, calls, controller } = setup(t, [
    { headers: { 'content-length': String(maxUploadBytes + 1) } },
    { chunks: [Buffer.alloc(maxUploadBytes), Buffer.alloc(1)] },
    { statusCode: 403, chunks: [Buffer.from('private error body')] },
  ])
  for (let i = 0; i < 2; i++) await assert.rejects(download(url), { code: 'REMOTE_FILE_TOO_LARGE' })
  await assert.rejects(download(url), { code: 'REMOTE_FETCH_FAILED' })
  controller.abort()
  await assert.rejects(download(url), { name: 'AbortError' })
  assert.equal(calls.length, 3)
})

test('HTTP/2 uses the negotiated TLS socket and the same size and redirect checks', async (t) => {
  const { download, calls, controller } = setup(t, [{}, {}, {}])
  const socket = Object.assign(new PassThrough(), { alpnProtocol: 'h2' })
  t.mock.method(tls, 'connect', () => {
    queueMicrotask(() => socket.emit('secureConnect'))
    return socket
  })
  let count = 0
  t.mock.method(http2, 'connect', (_origin: string, options: http2.ClientSessionOptions) => {
    assert.equal(options.createConnection?.(url, options), socket)
    const session = Object.assign(new EventEmitter(), {
      request(headers: http2.OutgoingHttpHeaders, options: { signal: AbortSignal }) {
        const stream = new PassThrough()
        if (count === 3) {
          options.signal.addEventListener('abort', () => stream.destroy(new Error('cancelled')))
          queueMicrotask(() => controller.abort())
          return stream
        }
        const info = [
          { ':status': 302, location: '/next?key=a' },
          { ':status': 200, 'content-type': 'application/json' },
          { ':status': 200, 'content-length': String(maxUploadBytes + 1) },
        ][count++]
        if (count === 2) assert.equal(headers[':path'], '/next?key=a')
        queueMicrotask(() => {
          stream.emit('response', info)
          stream.end('{}')
        })
        return stream
      },
      destroy() {},
    })
    return session
  })
  const result = await download(url)
  assert.equal(result.bytes.toString(), '{}')
  assert.equal(result.type, 'application/json')
  await assert.rejects(download(url), { code: 'REMOTE_FILE_TOO_LARGE' })
  await assert.rejects(download(url), { name: 'AbortError' })
  assert.equal(calls.length, 0)
})

test('A configured virtual DNS range is bounded independently from the interface mask', (t) => {
  t.mock.method(os, 'networkInterfaces', () => ({
    adapter: [{ family: 'IPv4', internal: false, address: '198.18.0.1', cidr: '198.18.0.1/30' }],
    another: [{ family: 'IPv4', internal: false, address: '198.19.2.5' }],
  }))
  const policy = importPolicy({ NOBOT_IMPORT_DOMAINS: 'cards.example', NOBOT_IMPORT_FAKE_IP_CIDR: '198.19.2.0/24' })
  const answers = ['198.18.1.1', '198.19.2.5', '198.19.2.6', '198.19.3.7', '127.0.0.1'].map((address) => ({
    address,
    family: 4,
  }))
  assert.deepEqual(addressSelector(policy)('cards.example', policy.direct, answers), [
    { address: '198.19.2.6', family: 4 },
  ])
})

test('Import policy validates configuration and captures it once per downloader', async (t) => {
  const invalid = { code: 'INVALID_IMPORT_CONFIG' }
  for (const cidr of [
    '198.18.1.1',
    '198.18.0.0/14',
    '198.18.1.1/24',
    '198.18.1.0/33',
    '10.0.0.0/8',
    '127.0.0.1/32',
    '2001:2::/48',
    'bad',
  ]) {
    assert.throws(() => createDownloader({ NOBOT_IMPORT_FAKE_IP_CIDR: cidr }), invalid)
  }
  for (const domain of [
    '*.com',
    '127.0.0.1',
    'example.com:443',
    'raw.example.localhost',
    'https://cards.example',
    'cards.example,,cdn.example',
  ]) {
    assert.throws(() => createDownloader({ NOBOT_IMPORT_DOMAINS: domain }), invalid)
  }
  assert.deepEqual(importPolicy({ NOBOT_IMPORT_DOMAINS: '' }).direct, [])
  assert.ok(importPolicy({}).direct.includes('raw.githubusercontent.com'))
  const { controller, calls } = setup(t, [{}])
  const settings = { NOBOT_IMPORT_DOMAINS: ' Cards.Example, *.Media.Example ' }
  const importer = createDownloader(settings)
  settings.NOBOT_IMPORT_DOMAINS = 'invalid.example'
  const { signal } = controller
  assert.equal((await importer.character(url.href, signal)).bytes.toString(), 'ok')
  await assert.rejects(importer.book(url.href, signal), { code: 'IMPORT_KIND_MISMATCH' })
  await assert.rejects(importer.character('https://invalid.example/test.png', signal), { code: 'IMPORT_HOST_DENIED' })
  controller.abort()
  await assert.rejects(importer.character(url.href, signal), { code: 'REQUEST_CANCELLED' })
  assert.equal(calls.length, 1)
})

test('Network changes are picked up between downloads and host interface addresses always stay local', (t) => {
  const adapters = t.mock.method(os, 'networkInterfaces', () => ({
    lan: [
      { family: 'IPv4', internal: false, address: '1.1.1.1' },
      { family: 'IPv6', internal: false, address: '2606:4700:4700::1111' },
    ],
  }))
  const policy = importPolicy({})
  const answers = ['1.1.1.1', '2606:4700:4700::1111', '8.8.8.8'].map((address) => ({ address, family: isIP(address) }))
  assert.deepEqual(addressSelector(policy)('host.example', [], answers), [answers[2]])
  adapters.mock.mockImplementation(() => {
    throw new Error('system failure')
  })
  assert.throws(() => addressSelector(policy), { code: 'REMOTE_FETCH_FAILED' })
})
