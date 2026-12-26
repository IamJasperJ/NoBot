import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { DatabaseSync } from 'node:sqlite'
import { type TestContext, test } from 'node:test'
import { type Endpoint, endpointBase } from '../shared/endpoints.ts'
import { ChatStore } from '../src/chats/store.ts'
import { modelRequest, redactKeys } from '../src/providers/models.ts'
import { createApp } from '../src/server/app.ts'

async function fixture(t: TestContext) {
  const mock = createServer()
  mock.listen(0, '127.0.0.1')
  await once(mock, 'listening')
  const address = mock.address()
  assert.ok(address && typeof address !== 'string')
  const service = createApp(new ChatStore(new DatabaseSync(':memory:')))
  t.after(async () => {
    mock.close()
    mock.closeAllConnections()
    await service.close()
  })
  async function api(path: string, method: string, body?: unknown, expected = 200) {
    const res = await service.app.request(`http://localhost/api${path}`, {
      method,
      headers: { 'X-NoBot': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    const data = await res.text()
    assert.equal(res.status, expected, data)
    assert.doesNotMatch(data, /sk-test-|private-error|Bearer /)
    return JSON.parse(data)
  }
  return { api, mock, host: `http://127.0.0.1:${address.port}`, store: service.store }
}

test('Endpoint URLs accept full completion paths and keep reverse proxy prefixes', () => {
  for (const [value, prefix] of [
    ['https://example.org/chat/completions', 'https://example.org'],
    ['https://example.org/edge/models/chat/completions', 'https://example.org/edge/models'],
  ] as const) {
    assert.equal(endpointBase(value), prefix)
    assert.equal(endpointBase(prefix, prefix), prefix)
  }
  assert.equal(endpointBase('http://127.0.0.1:11434'), 'http://127.0.0.1:11434/v1')
  assert.equal(endpointBase('https://example.org/p/v1/chat/completions/'), 'https://example.org/p/v1')
  assert.equal(endpointBase(' https://example.org/x/models '), 'https://example.org/x')
  for (const invalid of [
    'ftp://example.org',
    'https://api:key@example.org',
    'https://example.org?token=secret',
    'https://example.org/#key',
  ])
    assert.equal(endpointBase(invalid), null)
})

test('Two saved connections with the same model route independently through Pi and keep credentials private', async (t) => {
  const { api, mock, host, store } = await fixture(t)
  const calls: { path?: string; auth?: string; body?: string }[] = []
  mock.on('request', async (req, res) => {
    let text = ''
    for await (const chunk of req) text += chunk
    calls.push({ path: req.url, auth: req.headers.authorization, body: text ? JSON.parse(text).model : undefined })
    if (req.url?.endsWith('/models'))
      return res.end(JSON.stringify({ data: [{ id: 'vendor/rp' }, { id: 'a' }, { id: 'vendor/rp' }] }))
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const chunk = {
      id: 'test',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'vendor/rp',
      choices: [{ index: 0, delta: { role: 'assistant', content: 'answer' }, finish_reason: 'stop' }],
    }
    res.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`)
  })
  const add = (name: string) =>
    api(
      '/endpoints',
      'POST',
      {
        name,
        baseUrl: `${host}/${name}/v1/chat/completions`,
        apiKey: `sk-test-${name}`,
        contextWindow: 24576,
        maxTokens: 2048,
      },
      201,
    ) as Promise<Endpoint>
  const a = await add('A'),
    b = await add('B')
  assert.notEqual(a.id, b.id)
  assert.equal(a.baseUrl, `${host}/A/v1`)
  const model = (endpoint: Endpoint) => `${endpoint.id}/vendor/rp`
  for (const endpoint of [a, b]) {
    assert.deepEqual(await api(`/providers/${endpoint.id}/models`, 'POST'), ['a', 'vendor/rp'])
    await api('/providers/test', 'POST', { model: model(endpoint) })
    const caps = await api(`/providers/capabilities?model=${encodeURIComponent(model(endpoint))}`, 'GET')
    assert.ok(caps.supported.includes('minP'))
    assert.equal(caps.contextWindow, 24576)
    assert.equal(caps.maxTokens, 2048)
  }
  assert.equal((await api('/providers', 'GET')).endpoints.length, 2)
  assert.deepEqual(
    calls.map((c) => [c.path, c.auth, c.body]),
    ['A', 'B'].flatMap((k) => [
      [`/${k}/v1/models`, `Bearer sk-test-${k}`, undefined],
      [`/${k}/v1/chat/completions`, `Bearer sk-test-${k}`, 'vendor/rp'],
    ]),
  )
  assert.equal(redactKeys('echo sk-test-B'), 'echo ***')
  const update = { name: 'Renamed A', baseUrl: a.baseUrl, revision: a.revision, contextWindow: 24576, maxTokens: 2048 }
  const changed = await api(`/endpoints/${a.id}`, 'PUT', update)
  assert.equal(changed.id, a.id)
  assert.equal((await modelRequest(model(a))).apiKey, 'sk-test-A')
  await api(`/endpoints/${a.id}`, 'PUT', update, 409)
  await api(`/endpoints/${a.id}`, 'PUT', { ...update, baseUrl: b.baseUrl, revision: changed.revision }, 400)
  await api('/endpoints', 'POST', { ...update, apiKey: 'sk-test-key', revision: undefined }, 409)
  await api('/app-settings', 'PATCH', { model: model(a) })
  await api(`/endpoints/${a.id}`, 'DELETE', { revision: changed.revision }, 409)
  const chat = store.start(1, { actors: [], muted: [] }, { model: model(b) })
  await api(`/endpoints/${b.id}`, 'DELETE', { revision: b.revision }, 409)
  store.configure(chat, { model: null })
  await api(`/endpoints/${b.id}`, 'DELETE', { revision: b.revision })
  await assert.rejects(modelRequest(model(b)), { code: 'ENDPOINT_NOT_FOUND' })
})

test('Model discovery refuses redirects and never exposes upstream errors or headers', async (t) => {
  const { api, host, mock } = await fixture(t)
  let redirected = false
  mock.on('request', (req, res) => {
    if (req.url === '/redirect/models') return res.writeHead(302, { Location: `${host}/destination` }).end()
    if (req.url === '/destination') redirected = true
    if (req.url === '/denied/models') return res.writeHead(401).end('private-error')
    if (req.url === '/large/models') return res.end(' '.repeat(2 * 1024 * 1024 + 1))
    res.end('private-error')
  })
  for (const name of ['redirect', 'denied', 'large', 'malformed']) {
    const { id } = await api('/endpoints', 'POST', { name, baseUrl: `${host}/${name}`, apiKey: 'sk-test-key' }, 201)
    await api(`/providers/${id}/models`, 'POST', undefined, 400)
  }
  assert.equal(redirected, false)
  await api('/providers/openai/models', 'POST', undefined, 400)
})
