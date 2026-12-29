import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { DatabaseSync } from 'node:sqlite'
import { type TestContext, test } from 'node:test'
import { type Endpoint, endpointBase } from '../shared/endpoints.ts'
import { ChatStore } from '../src/chats/store.ts'
import { modelRequest, redactKeys } from '../src/providers/models.ts'
import { ChatSession } from '../src/runtime/session.ts'
import { createWorkspace } from '../src/server/workspace.ts'

async function fixture(t: TestContext) {
  const mock = createServer()
  mock.listen(0, '127.0.0.1')
  await once(mock, 'listening')
  const address = mock.address()
  assert.ok(address && typeof address !== 'string')
  const service = createWorkspace(new ChatStore(new DatabaseSync(':memory:')))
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
test('Anonymous endpoints use a private header policy and the same custom fields for test, preview and live replies', async (t) => {
  const { api, host, mock, store } = await fixture(t)
  const calls: {
    url: string
    headers: typeof import('node:http').IncomingMessage.prototype.headers
    body: Record<string, unknown>
  }[] = []
  mock.on('request', async (req, res) => {
    let raw = ''
    for await (const part of req) raw += part
    const body = JSON.parse(raw || '{}')
    calls.push({ url: req.url!, headers: req.headers, body })
    if (req.url?.endsWith('/models')) {
      res.end(JSON.stringify({ data: [{ id: 'rp' }] }))
      return
    }
    if (body.stream === false) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          id: 'ok',
          object: 'chat.completion',
          model: 'rp',
          created: 1,
          choices: ['first', 'second', 'third'].map((content, index) => ({
            index,
            message: { role: 'assistant', content },
            finish_reason: 'stop',
          })),
          usage: { prompt_tokens: 8, completion_tokens: 10, total_tokens: 18 },
        }),
      )
    } else {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end(
        `data: ${JSON.stringify({ id: 'ok', object: 'chat.completion.chunk', model: 'rp', created: 1, choices: [{ index: 0, delta: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`,
      )
    }
  })
  const config = {
    name: 'Local',
    baseUrl: host,
    auth: 'none',
    headers: { 'X-Client-Token': 'secret-private-sample' },
    body: { min_p: 0.2, custom: { feature: 1 } },
    omit: ['top_p', 'stream_options'],
  }
  const item = await api('/endpoints', 'POST', config, 201)
  const model = `${item.id}/rp`
  assert.doesNotMatch(JSON.stringify(item), /secret-private-sample/)
  assert.equal(redactKeys('secret-private-sample'), '***')
  await api(`/providers/${item.id}/models`, 'POST')
  await api('/providers/test', 'POST', { model })
  const { preset } = store.prompts.get('tavern')
  const id = store.prompts.create({
    ...preset,
    keepPrompt: true,
    generation: { topP: 0.7 },
    completion: { n: 3, stream: false, reasoningEffort: 'low', showThoughts: false },
  }).id
  const chat = store.start(1, { actors: [], muted: [] }, { promptPreset: id, model })
  const path = `/worlds/1/chats/${chat.id}`
  const op = { type: 'ask', text: 'Question' }
  const preview = await api(`${path}/prompt-preview`, 'POST', { revision: chat.revision, operation: op })
  assert.equal(preview.requestParams.stream, false)
  assert.equal(preview.requestParams.min_p, 0.2)
  assert(!('top_p' in preview.requestParams))
  const session = new ChatSession(store, chat)
  await session.ask(model, op.text)
  assert.equal(calls.length, 3)
  for (const c of calls) {
    assert.equal(c.headers.authorization, undefined)
    assert.equal(c.headers['x-client-token'], 'secret-private-sample')
  }
  assert.equal(calls[1]!.body.min_p, 0.2)
  assert.deepEqual(calls[2]!.body, { ...preview.requestParams, messages: preview.messages })
  const next = session.currentChat!
  const alternatives = store.alternatives(next, next.leaf!)
  assert.deepEqual(
    alternatives.map((m) => m.preview),
    ['first', 'second', 'third'],
  )
  const reports = await api(`${path}/messages/${next.leaf}/prompts`, 'GET')
  assert.equal(reports.length, 1)
  assert.equal(reports[0].prompt.at(-1).content, 'Question')
  assert.equal((await api(`${path}/messages/${alternatives[1]!.id}/prompts`, 'GET')).length, 0)
  assert.equal(store.history(next).at(-1)?.content, 'first')
  await api('/endpoints', 'POST', { ...config, name: 'unsafe', headers: { Host: 'other' } }, 400)
  await api('/endpoints', 'POST', { ...config, name: 'unsafe', body: { messages: [] } }, 400)
  const updated = await api(`/endpoints/${item.id}`, 'PUT', {
    name: config.name,
    baseUrl: `${host}/changed`,
    revision: item.revision,
    auth: 'none',
  })
  assert.deepEqual(updated.headerNames, [])
})

test('Nested custom request data is bounded and cannot expose credentials in public connection fields', async (t) => {
  const { api, host } = await fixture(t)
  const data = { name: 'Bounded', auth: 'none', baseUrl: host }
  const secret = 'hidden-value-for-a-private-field'
  let nested: unknown = 0
  for (let n = 0; n < 300; n++) nested = [nested]
  for (const body of [
    { options: { api_key: secret } },
    { items: [{ ApiKey: secret }] },
    { extra: { authorization: secret } },
    { extra: { 'access-token': secret } },
    { context: { headers: { 'X-Credential': secret } } },
    { meta: { password: secret } },
    { flags: { constructor: secret } },
    { extra: { token: secret } },
    { nested },
    { options: Array(2050).fill(false) },
  ]) {
    const result = await api('/endpoints', 'POST', { ...data, body }, 400)
    assert(!JSON.stringify(result).includes(secret))
  }
  const safe = {
    options: { stop_token_ids: [1, 2, 3], reasoning: { enabled: false }, weights: { '10': 0.25 }, threshold: null },
  }
  const added = await api('/endpoints', 'POST', { ...data, body: safe }, 201)
  assert.deepEqual(added.body, safe)
  assert(!JSON.stringify(await api('/providers', 'GET')).includes(secret))
})

test('Overlapping private headers are redacted and changing URL resets credentials and custom fields on every request', async (t) => {
  const { api, host, mock, store } = await fixture(t)
  const calls: { path: string; authorization?: string; private?: string; field?: string }[] = []
  mock.on('request', async (req, res) => {
    let raw = ''
    for await (const part of req) raw += part
    const path = req.url!
    const custom = String(req.headers['x-test-client'] ?? '')
    calls.push({
      path,
      authorization: req.headers.authorization,
      private: custom,
      field: raw ? JSON.parse(raw).hint : undefined,
    })
    if (path.endsWith('/models'))
      return res.end(
        JSON.stringify({
          data: [
            { id: 'model' },
            { id: 'secret-value-private' },
            { id: 'bare-token-only' },
            { id: 'x-bare-token-only' },
          ],
        }),
      )
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const event = {
      id: 'id',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'model',
      choices: [{ index: 0, delta: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
    }
    res.end(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`)
  })
  const name = 'Overlap'
  const first = await api(
    '/endpoints',
    'POST',
    {
      name,
      auth: 'none',
      baseUrl: `${host}/original/v1`,
      headers: {
        'X-Test-Client': 'secret-value-private',
        'X-Test-Short': 'secret-value',
        Authorization: 'Bearer bare-token-only',
      },
      body: { hint: 'first' },
      omit: ['stream_options'],
      reasoning: true,
    },
    201,
  )
  assert.equal(
    redactKeys('secret-value-private secret-value Bearer bare-token-only bare-token-only'),
    '*** *** *** ***',
  )
  const model = `${first.id}/model`
  const list = `/providers/${first.id}/models`
  assert.deepEqual(await api(list, 'POST'), ['model'])
  await api('/providers/test', 'POST', { model })
  const chat = store.start(1, { actors: [], muted: [] }, { model })
  await new ChatSession(store, chat).ask(model, 'First')
  const edited = await api(`/endpoints/${first.id}`, 'PUT', {
    name,
    auth: 'none',
    baseUrl: `${host}/other/v1`,
    revision: first.revision,
  })
  assert.deepEqual(edited.headerNames, [])
  assert.equal(edited.body, undefined)
  assert.equal(edited.omit, undefined)
  assert.equal(edited.reasoning, undefined)
  await api(list, 'POST')
  await api('/providers/test', 'POST', { model })
  await new ChatSession(store, store.cursor(chat.id, 1)).ask(model, 'Next')
  assert.equal(calls.length, 6)
  for (const [index, call] of calls.entries()) {
    const old = index < 3
    assert.equal(call.private, old ? 'secret-value-private' : '')
    assert.equal(call.authorization, old ? 'Bearer bare-token-only' : undefined)
    assert.equal(call.field, old && index !== 0 ? 'first' : undefined)
    assert.ok(call.path.startsWith(old ? '/original/' : '/other/'))
  }
})

test('Missing provider limits follow the preset per field and the wire request matches preview', async (t) => {
  const { api, mock, host, store } = await fixture(t)
  const calls: { model: string; max_tokens: number; messages: unknown[] }[] = []
  let reported = true
  mock.on('request', async (req, res) => {
    if (req.url?.endsWith('/models'))
      return res.end(
        JSON.stringify({
          data: [
            { id: 'alias' },
            { id: 'partial', context_length: 100000 },
            {
              id: 'limited',
              ...(reported
                ? { context_window: 120000, top_provider: { max_completion_tokens: 4096 }, tokenizer: 'o200k_base' }
                : {}),
            },
            { id: 'invalid', max_tokens: -1, context_length: 1e30, tokenizer: 'unknown' },
          ],
        }),
      )
    let body = ''
    for await (const chunk of req) body += chunk
    calls.push(JSON.parse(body))
    const chunk = {
      id: 'ok',
      object: 'chat.completion.chunk',
      model: 'alias',
      created: 1,
      choices: [{ index: 0, delta: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
    }
    res
      .writeHead(200, { 'content-type': 'text/event-stream' })
      .end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`)
  })
  const endpoint = await api('/endpoints', 'POST', { name: 'Caps', baseUrl: host, apiKey: 'sk-test-source' }, 201)
  const list = `/providers/${endpoint.id}/models`
  await api(list, 'POST')
  const preset = store.prompts.create({
    ...store.prompts.get('tavern').preset,
    generation: { contextWindow: 2000000, maxTokens: 30000 },
  })
  const model = (name: string) => `${endpoint.id}/${name}`
  const chat = store.start(1, { actors: [], muted: [] }, { model: model('alias'), promptPreset: preset.id })
  const session = new ChatSession(store, chat, null, 'visible')
  const preview = (name: string) => session.preview(model(name), { type: 'ask', text: 'hello' })
  const unknown = preview('alias')
  assert.partialDeepStrictEqual(unknown.budget, {
    window: 2000000,
    output: 30000,
    windowSource: 'preset',
    outputSource: 'preset',
  })
  assert.partialDeepStrictEqual(preview('invalid').budget, { window: 2000000, output: 30000 })
  assert.partialDeepStrictEqual(preview('partial').budget, {
    window: 100000,
    output: 30000,
    windowSource: 'provider',
    outputSource: 'preset',
  })
  assert.partialDeepStrictEqual(preview('limited').budget, { window: 120000, output: 4096 })
  assert.equal(preview('limited').encoding, 'o200k_base')
  await session.ask(model('alias'), 'hello')
  assert.equal(calls.length, 1)
  assert.equal(calls[0]?.max_tokens, 30000)
  assert.deepEqual(calls[0]?.messages, unknown.messages)
  reported = false
  await api(list, 'POST')
  assert.partialDeepStrictEqual(preview('limited').budget, { window: 2000000, output: 30000 })
})

test('A model override follows only its endpoint and model, retains auth and clears on a URL change', async (t) => {
  const { api, host, mock, store } = await fixture(t)
  mock.on('request', (_, res) =>
    res.end(JSON.stringify({ data: [{ id: 'org/a', context_length: 48000 }, { id: 'org/b' }] })),
  )
  const ep = await api(
    '/endpoints',
    'POST',
    { name: 'limits-override', baseUrl: host, apiKey: 'sk-test-123', headers: { 'X-Special': 'private-value' } },
    201,
  )
  const route = `/endpoints/${ep.id}/limits`
  const get = (name: string) => api(`/providers/capabilities?model=${ep.id}/org/${name}`, 'GET')
  const data = {
    model: 'org/a',
    revision: ep.revision,
    limits: { contextWindow: 64000, maxTokens: 6000, encoding: 'o200k_base' },
  }
  await api(route, 'PUT', { ...data, limits: { maxTokens: 1024, contextWindow: 512 } }, 400)
  await api(route, 'PUT', { ...data, model: 'private-value' }, 400)
  await api(route, 'PUT', { ...data, limits: { encoding: 'custom' } }, 400)
  const saved = await api(route, 'PUT', data)
  await api(route, 'PUT', data, 409)
  assert.partialDeepStrictEqual(await get('a'), { contextWindow: 64000, windowSource: 'model', encoding: 'o200k_base' })
  assert.partialDeepStrictEqual(await get('b'), { windowSource: 'connection', maxTokens: 8192 })
  assert.equal(store.catalog.endpoints.endpointKey(ep.id).headers['X-Special'], 'private-value')
  await api(`/providers/${ep.id}/models`, 'POST')
  assert.partialDeepStrictEqual(await get('a'), {
    contextWindow: 48000,
    windowSource: 'provider',
    maxTokens: 6000,
    outputSource: 'model',
  })
  const cleared = await api(route, 'PUT', { model: 'org/a', revision: saved.revision, limits: null })
  assert.partialDeepStrictEqual(await get('a'), {
    contextWindow: 48000,
    windowSource: 'provider',
    outputSource: 'connection',
  })
  const again = await api(route, 'PUT', { ...data, revision: cleared.revision })
  await api(`/endpoints/${ep.id}`, 'PUT', {
    name: 'moved',
    baseUrl: `${host}/next`,
    revision: again.revision,
    apiKey: 'sk-test-456',
  })
  assert.partialDeepStrictEqual(await get('a'), { windowSource: 'connection', outputSource: 'connection', info: {} })
  assert.equal((await get('a')).encoding, undefined)
})
