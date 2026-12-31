import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { type TestContext, test } from 'node:test'
import { type Endpoint, endpointBase } from '../shared/endpoints.ts'
import { ChatStore } from '../src/chats/store.ts'
import { completionPayload } from '../src/providers/completions.ts'
import { createVault } from '../src/providers/credentials.ts'
import { endpointInput } from '../src/providers/endpoints.ts'
import { createCatalog } from '../src/providers/models.ts'
import { sharedModels } from '../src/providers/shared.ts'
import { ChatSession } from '../src/runtime/session.ts'
import { createWorkspace } from '../src/server/workspace.ts'

async function fixture(t: TestContext) {
  const mock = createServer()
  mock.listen(0, '127.0.0.1')
  await once(mock, 'listening')
  const address = mock.address()
  assert.ok(address && typeof address !== 'string')
  const root = mkdtempSync(join(tmpdir(), 'nobot-providers-'))
  const vault = createVault(root)
  const service = createWorkspace(new ChatStore(new DatabaseSync(':memory:'), createCatalog(vault)))
  t.after(async () => {
    mock.close()
    mock.closeAllConnections()
    await service.close()
    await vault.close()
    rmSync(root, { recursive: true, force: true })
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

test('Compatible API keys normalize the operation once for discovery and actual requests', async (t) => {
  const { api, mock, host, store } = await fixture(t)
  const calls: string[] = []
  mock.on('request', (req, res) => {
    calls.push(req.url!)
    if (req.method === 'GET') return res.end(JSON.stringify({ data: [{ id: 'sample' }] }))
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(
      'data: {"choices":[{"index":0,"delta":{"role":"assistant","content":"OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
    )
  })
  const key = '/providers/compatible/key'
  for (const [address, base] of [
    ['/v1/chat/completions/', '/v1'],
    ['/v1/models', '/v1'],
    ['/chat/completions', ''],
    ['/edge/models/chat/completions', '/edge/models'],
  ] as const) {
    await api(key, 'PUT', { baseUrl: host + address, apiKey: 'sk-test-value' })
    assert.equal((await store.catalog.providerConfig('compatible')).baseUrl, host + base)
    await api(key, 'PUT', { baseUrl: host + base, apiKey: 'sk-test-rotated' })
    await api('/providers/compatible/models', 'POST')
    await new ChatSession(store, store.start(1, { actors: [], muted: [] })).ask('compatible/sample', 'hi')
    assert.deepEqual(calls.splice(0), [`${base}/models`, `${base}/chat/completions`])
  }
  for (const suffix of ['?', '#', '?query', '/models#secret'])
    await api(key, 'PUT', { baseUrl: host + suffix, apiKey: 'sk-test-value' }, 400)
  await api('/providers/anthropic/key', 'PUT', { baseUrl: `${host}/models`, apiKey: 'sk-test-native' })
  assert.equal((await store.catalog.providerConfig('anthropic')).baseUrl, `${host}/models`)
})

test('Timeout overrides follow the saved connection for both direct and published model requests', async (t) => {
  const { api, host, store } = await fixture(t)
  const base = { name: 'Timeouts', baseUrl: host, auth: 'none' }
  for (const timeouts of [{ first: 0 }, { idle: 3601 }, { buffered: 2.5 }, { first: '1' }, { unknown: 1 }, null])
    await api('/endpoints', 'POST', { ...base, timeouts }, 400)

  const ep = await api('/endpoints', 'POST', base, 201)
  const route = `/endpoints/${ep.id}`
  const model = `${ep.id}/demo`
  assert.equal(store.catalog.resolveModel(model).timeouts, undefined)
  const shared = sharedModels(store.catalog.vault)
  const { id } = await shared.publish({ endpoint: ep.id, revision: ep.revision, name: 'Published', model: 'demo' })
  const member = createCatalog((await fixture(t)).store.catalog.vault, { shared, restricted: true })
  const timeouts = { first: 1, idle: 90, buffered: 3600 }
  const saved = await api(route, 'PUT', { ...base, revision: ep.revision, timeouts })
  assert.deepEqual((await api('/providers', 'GET')).endpoints[0].timeouts, timeouts)
  assert.deepEqual((await store.catalog.modelRequest(model)).model.timeouts, timeouts)
  assert.deepEqual((await member.modelRequest(`shared/${id}`)).model.timeouts, timeouts)
  assert.equal(member.resolveModel('compatible/demo').timeouts, undefined)

  const retained = await api(route, 'PUT', { ...base, revision: saved.revision })
  assert.deepEqual(retained.timeouts, timeouts)
  const partial = await api(route, 'PUT', { ...base, revision: retained.revision, timeouts: { idle: 45 } })
  assert.deepEqual(member.resolveModel(`shared/${id}`).timeouts, { idle: 45 })
  const reset = await api(route, 'PUT', { ...base, revision: partial.revision, timeouts: {} })
  assert.equal(reset.timeouts, undefined)
  assert.equal(member.resolveModel(`shared/${id}`).timeouts, undefined)
})

test('Output length aliases cannot bypass the shared request budget or mask the active field', async (t) => {
  const { api, host, store } = await fixture(t)
  const base = { name: 'Budget', auth: 'none' as const, baseUrl: host, contextWindow: 4096, maxTokens: 512 }
  for (const name of [
    'max_tokens',
    'maxTokens',
    'maxCompletionTokens',
    'max_completion_tokens',
    'max_output_tokens',
    'maxOutputTokens',
    'MAX_OUTPUT_TOKENS',
    'max_new_tokens',
  ]) {
    for (const fields of [{ body: { [name]: 1 } }, { omit: [name] }]) {
      assert.equal(endpointInput.safeParse({ ...base, ...fields }).success, false)
      assert.throws(() => completionPayload({ max_tokens: 512 }, fields), { code: 'INVALID_CUSTOM_REQUEST' })
    }
  }
  for (const key of ['generationConfig', 'generation_config', 'config', 'extra_body']) {
    await api('/endpoints', 'POST', { ...base, body: { [key]: { maxOutputTokens: 10 } } }, 400)
  }
  await assert.rejects(store.catalog.endpoints.saveEndpoint({ ...base, body: { maxOutputTokens: 40 } }), {
    code: 'INVALID_CUSTOM_REQUEST',
  })
  const body = { reasoning: { max_tokens: 128 } }
  const saved = await api('/endpoints', 'POST', { ...base, body }, 201)
  assert.deepEqual(saved.body, body)
})

test('Unreported reasoning passes presets through, while model declarations and overrides are authoritative', async (t) => {
  const { api, mock, host, store } = await fixture(t)
  const calls: Record<string, unknown>[] = []
  mock.on('request', async (req, res) => {
    if (req.method === 'GET')
      return res.end(
        JSON.stringify({
          data: [
            { id: 'sample', maxOutputTokens: 222 },
            { id: 'yes', supports_reasoning: true },
            { id: 'no', supports_reasoning: false, supported_parameters: ['reasoning_effort'] },
            { id: 'gemini-3-pro', supports_reasoning: true },
            { id: 'levels', supported_reasoning_efforts: ['low', 'medium'] },
          ],
        }),
      )
    let text = ''
    for await (const chunk of req.setEncoding('utf8')) text += chunk
    calls.push(JSON.parse(text))
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(
      'data: {"choices":[{"index":0,"delta":{"role":"assistant","content":"OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
    )
  })
  const ep = await api('/endpoints', 'POST', { name: 'Test', baseUrl: host, auth: 'none', reasoning: false }, 201)
  const saved = store.prompts.create({
    ...store.prompts.get('tavern').preset,
    completion: { reasoningEffort: 'high', showThoughts: true },
    generation: { maxTokens: 321 },
  })
  const check = async (id: string, reasoning: boolean | null, effort?: string, output = 321) => {
    const model = `${ep.id}/${id}`
    const caps = await api(`/providers/capabilities?model=${model}`, 'GET')
    assert.equal(caps.reasoning, reasoning)
    const session = new ChatSession(store, store.start(1, { actors: [], muted: [] }, { promptPreset: saved.id }))
    const preview = session.preview(model, { type: 'ask', text: 'test' })
    assert.equal(preview.requestParams?.reasoning_effort, effort)
    assert.equal(preview.requestParams?.include_reasoning, reasoning === false ? undefined : true)
    assert.equal(preview.requestParams?.max_tokens, output)
    await session.ask(model, 'test')
    assert.deepEqual(calls.at(-1), { ...preview.requestParams, messages: preview.messages })
  }
  await check('sample', null, 'high')
  await api(`/providers/${ep.id}/models`, 'POST')
  await check('sample', null, 'high', 222)
  await check('no', false)
  await check('yes', true, 'high')
  await check('levels', true, 'medium')
  assert.deepEqual((await api(`/providers/capabilities?model=${ep.id}/gemini-3-pro`, 'GET')).reasoningLevels, [
    'low',
    'high',
  ])
  await api(`/endpoints/${ep.id}/limits`, 'PUT', {
    revision: ep.revision,
    model: 'no',
    limits: { efforts: 'preserve' },
  })
  await check('no', true, 'high')
  assert.equal(store.prompts.get(saved.id).preset.completion?.reasoningEffort, 'high')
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
  assert.equal(store.catalog.redactKeys('echo sk-test-B'), 'echo ***')
  const update = { name: 'Renamed A', baseUrl: a.baseUrl, revision: a.revision, contextWindow: 24576, maxTokens: 2048 }
  const changed = await api(`/endpoints/${a.id}`, 'PUT', update)
  assert.equal(changed.id, a.id)
  assert.equal((await store.catalog.modelRequest(model(a))).apiKey, 'sk-test-A')
  await api(`/endpoints/${a.id}`, 'PUT', update, 409)
  await api(`/endpoints/${a.id}`, 'PUT', { ...update, baseUrl: b.baseUrl, revision: changed.revision }, 400)
  await api('/endpoints', 'POST', { ...update, apiKey: 'sk-test-key', revision: undefined }, 409)
  await api('/app-settings', 'PATCH', { model: model(a) })
  await api(`/endpoints/${a.id}`, 'DELETE', { revision: changed.revision }, 409)
  const chat = store.start(1, { actors: [], muted: [] }, { model: model(b) })
  await api(`/endpoints/${b.id}`, 'DELETE', { revision: b.revision }, 409)
  store.configure(chat, { model: null })
  await api(`/endpoints/${b.id}`, 'DELETE', { revision: b.revision })
  await assert.rejects(store.catalog.modelRequest(model(b)), { code: 'ENDPOINT_NOT_FOUND' })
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
  assert.equal(store.catalog.redactKeys('secret-private-sample'), '***')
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
    store.catalog.redactKeys('secret-value-private secret-value Bearer bare-token-only bare-token-only'),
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

test('A model-specific policy is applied to the real stream, buffered replies and previews without editing presets', async (t) => {
  const { api, host, mock, store } = await fixture(t)
  const received: Record<string, unknown>[] = []
  mock.on('request', async (req, res) => {
    let json = ''
    for await (const part of req.setEncoding('utf8')) json += part
    const body = JSON.parse(json)
    received.push(body)
    if (
      body.messages.at(-1).role !== 'user' ||
      'top_p' in body ||
      'temperature' in body ||
      'frequency_penalty' in body
    ) {
      res
        .writeHead(400, { 'content-type': 'application/json' })
        .end(JSON.stringify({ error: { message: 'The conversation must end with a user message.' } }))
      return
    }
    const value = { role: 'assistant', content: 'OK' }
    const chunk = {
      id: 'demo',
      model: body.model,
      created: 1,
      object: body.stream ? 'chat.completion.chunk' : 'chat.completion',
      choices: [{ index: 0, finish_reason: 'stop', [body.stream ? 'delta' : 'message']: value }],
    }
    if (body.stream)
      res
        .writeHead(200, { 'content-type': 'text/event-stream' })
        .end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`)
    else res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(chunk))
  })
  const ep = await api(
    '/endpoints',
    'POST',
    { name: 'Compat', baseUrl: host, auth: 'none', body: { top_p: 0.5, custom_switch: true } },
    201,
  )
  const actor = store.characters.create({ name: 'Actor', greeting: 'Hi' })
  for (const stream of [true, false]) {
    const model = `${ep.id}/anthropic/claude-sonnet-5-6`
    const { preset } = store.prompts.get('tavern')
    preset.generation = { temperature: 1.3, topP: 0.85, frequencyPenalty: 0 }
    preset.completion = { stream, reasoningEffort: 'medium' }
    // Exercise multi-packet UTF-8 payloads in both HTTP modes.
    preset.prompts.find((p) => p.identifier === 'main')!.content = '海边的清晨。'.repeat(3900)
    const template = {
      ...preset.prompts[0]!,
      identifier: 'reply',
      name: 'Reply requirements',
      role: 'assistant' as const,
      depth: null,
      content: 'Style for {{char}}',
    }
    preset.prompts.push(template)
    preset.order.push({ identifier: 'reply', enabled: true })
    const saved = store.prompts.create(preset)
    const chat = store.start(1, { actors: [actor.id], muted: [] }, { promptPreset: saved.id, model })
    const session = new ChatSession(store, chat, null, 'visible')
    const preview = await session.previewAsync(model, { type: 'ask', text: 'Question' })
    assert.deepEqual(preview.messages.at(-1), { role: 'user', content: 'Style for Actor' })
    assert.partialDeepStrictEqual(preview.placements.find((m) => m.id === 'reply')!, {
      requested: 'assistant',
      role: 'user',
    })
    assert.deepEqual(
      preview.adjustments?.find((m) => m.field === 'lastRole'),
      { field: 'lastRole', from: 'assistant', to: 'user' },
    )
    await session.ask(model, 'Question')
    assert.deepEqual(received.at(-1), { ...preview.requestParams, messages: preview.messages })
    const next = session.currentChat!
    const report = store.reports(next, next.leaf!)[0]!
    assert.deepEqual(report.adjustments, preview.adjustments)
    assert.equal(received.at(-1)!.reasoning_effort, undefined)
    assert.deepEqual(
      preview.adjustments?.find((a) => a.field === 'reasoning_effort'),
      {
        field: 'reasoning_effort',
        from: 'medium',
        to: null,
      },
    )
    assert.equal(received.at(-1)!.custom_switch, true)
    assert.deepEqual(store.prompts.get(saved.id).preset, saved.preset)
    assert.deepEqual(
      store.timeline.page(next).map((m) => [m.role, m.content]),
      [
        ['assistant', 'Hi'],
        ['user', 'Question'],
        ['assistant', 'OK'],
      ],
    )
  }
  assert.equal(received.length, 2)
})

test('Reported capabilities, model overrides and defaults remain isolated by endpoint and model', async (t) => {
  const { api, host, mock, store } = await fixture(t)
  mock.on('request', (_req, res) =>
    res.end(
      JSON.stringify({
        data: [
          {
            id: 'alias',
            supports_assistant_prefill: false,
            supported_reasoning_efforts: ['none', 'low', 'high', 'max'],
          },
          { id: 'other', supports_assistant_prefill: 'false', thinking: { levels: ['unknown', 'secret-parameter'] } },
        ],
      }),
    ),
  )
  const first = await api('/endpoints', 'POST', { name: 'First endpoint', baseUrl: host, auth: 'none' }, 201)
  const second = await api('/endpoints', 'POST', { name: 'Second endpoint', baseUrl: host, auth: 'none' }, 201)
  const { preset } = store.prompts.get('tavern')
  preset.generation = { temperature: 1.3, topP: 0.7 }
  preset.completion = { prefill: 'Start', reasoningEffort: 'medium' }
  const saved = store.prompts.create(preset)
  const chat = store.start(1, { actors: [], muted: [] }, { promptPreset: saved.id })
  const view = (endpoint: string, id = 'alias') =>
    new ChatSession(store, chat).preview(`${endpoint}/${id}`, { type: 'ask', text: 'Go' })
  await api(`/providers/${first.id}/models`, 'POST')
  assert.equal(view(first.id).messages.at(-1)?.role, 'user')
  assert.equal(view(first.id).requestParams?.reasoning_effort, 'low')
  assert.equal(view(first.id, 'other').messages.at(-1)?.role, 'assistant')
  assert.equal(view(second.id).requestParams?.reasoning_effort, 'medium')
  const path = `/endpoints/${first.id}/limits`
  const config = {
    model: 'alias',
    revision: first.revision,
    limits: { lastAssistant: 'preserve', sampling: 'limited', efforts: 'preserve' },
  }
  await api(path, 'PUT', { ...config, limits: { efforts: ['bad'] } }, 400)
  await api(path, 'PUT', { ...config, limits: { lastAssistant: 'system' } }, 400)
  await api(path, 'PUT', { ...config, limits: { efforts: ['low', 'low'] } }, 400)
  const updated = await api(path, 'PUT', config)
  await api(`/providers/${first.id}/models`, 'POST')
  const overridden = view(first.id)
  assert.equal(overridden.messages.at(-1)?.role, 'assistant')
  assert.equal(overridden.requestParams?.reasoning_effort, 'medium')
  assert.equal(overridden.requestParams?.temperature, undefined)
  assert.equal(overridden.requestParams?.top_p, 0.7)
  assert.equal(view(second.id).requestParams?.temperature, 1.3)
  await api(path, 'PUT', { ...config, revision: updated.revision, limits: null })
  assert.equal(view(first.id).messages.at(-1)?.role, 'user')
  assert.equal(view(first.id).requestParams?.reasoning_effort, 'low')
})

test('A probe checks the active preset locally, then sends only a synthetic single turn and requires visible text', async (t) => {
  const { api, mock, host, store } = await fixture(t)
  const sent: Record<string, unknown>[] = []
  mock.on('request', async (req, res) => {
    let json = ''
    for await (const part of req.setEncoding('utf8')) json += part
    const body = JSON.parse(json)
    sent.push(body)
    if (body.messages.at(-1).role === 'assistant') {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'The conversation must end with a user message. private-error' } }))
      return
    }
    const delta = {
      role: 'assistant',
      ...(sent.length === 1 ? { reasoning_content: 'private-error' } : { content: 'OK' }),
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`)
  })
  const ep = await api('/endpoints', 'POST', { name: 'Probe', baseUrl: host, auth: 'none' }, 201)
  const model = `${ep.id}/demo`
  const selected = store.prompts.create({
    ...store.prompts.get('tavern').preset,
    generation: { temperature: 1.2, maxTokens: 4000, stop: ['hidden-stop'] },
    completion: { prefill: 'hidden-prefill', reasoningEffort: 'high', n: 3, stream: true },
  })
  const actor = store.characters.create({ name: 'hidden-character', greeting: 'hidden-greeting' })
  const chat = store.start(1, { actors: [actor.id], muted: [] }, { promptPreset: selected.id })
  const probe = (mode: string) => api('/providers/test', 'POST', { mode, model, worldId: 1, chatId: chat.id })
  const check = await probe('check')
  assert.equal(check.output, 4000)
  assert.equal(check.sent.role, 'assistant')
  assert.equal(sent.length, 0)
  const empty = await api('/providers/test', 'POST', { model })
  assert.partialDeepStrictEqual(empty, {
    ok: false,
    code: 'REASONING_ONLY_REPLY',
    providerStatus: 200,
    received: { textDeltas: 0, thinkingDeltas: 1 },
  })
  assert.equal(sent[0]!.max_tokens, 128)
  const failed = await probe('generate')
  assert.partialDeepStrictEqual(failed, { ok: false, code: 'MODEL_ASSISTANT_END', providerStatus: 400 })
  assert.equal(sent.length, 2)
  assert.equal(sent[1]!.max_tokens, 512)
  assert.equal(sent[1]!.stream, true)
  assert.equal(sent[1]!.n, undefined)
  assert.equal(sent[1]!.temperature, 1.2)
  assert.equal(sent[1]!.reasoning_effort, 'high')
  assert.equal(sent[1]!.tools, undefined)
  await api(`/endpoints/${ep.id}/limits`, 'PUT', {
    revision: ep.revision,
    model: 'demo',
    limits: {
      lastAssistant: 'user',
      protocol: 'openrouter',
      tokenField: 'max_completion_tokens',
    },
  })
  const success = await probe('generate')
  assert.partialDeepStrictEqual(success, {
    ok: true,
    providerStatus: 200,
    sent: { protocol: 'openrouter', role: 'user' },
    textChars: 2,
  })
  assert.equal(sent.length, 3)
  assert.equal(sent[2]!.max_tokens, undefined)
  assert.equal(sent[2]!.max_completion_tokens, 512)
  assert.deepEqual(sent[2]!.reasoning, { effort: 'high' })
  assert.doesNotMatch(JSON.stringify(sent), /hidden-|private-error|\{\{/)
  assert.deepEqual(store.cursor(chat.id, 1), chat)
  assert.deepEqual(store.prompts.get(selected.id), selected)
})

test('Capability discovery reads bounded input modes and effort metadata, with explicit per-model opt-outs', async (t) => {
  const { api, mock, host, store } = await fixture(t)
  mock.on('request', (_, res) =>
    res.end(
      JSON.stringify({
        data: [
          {
            id: 'demo',
            architecture: { input_modalities: ['text'] },
            metadata: { supported_reasoning_efforts: ['low', 'high', 'unknown'] },
            supported_parameters: ['max_completion_tokens', 'temperature'],
          },
          { id: 'vision', input_modalities: ['text', 'image'] },
          { id: 'no-info', input_modalities: ['bad-value'], supported_parameters: ['arbitrary-field'] },
        ],
      }),
    ),
  )
  const ep = await api(
    '/endpoints',
    'POST',
    { name: 'Models', baseUrl: host, auth: 'none', protocol: 'openrouter' },
    201,
  )
  const get = (id: string) => api(`/providers/capabilities?model=${ep.id}/${id}`, 'GET')
  await api(`/providers/${ep.id}/models`, 'POST')
  const { compatibility, input } = await get('demo')
  assert.partialDeepStrictEqual(compatibility, {
    protocol: 'openrouter',
    tokenField: 'max_completion_tokens',
    efforts: ['low', 'high'],
  })
  assert.equal(input, 'text')
  assert.equal((await get('vision')).input, 'image')
  assert.equal((await get('no-info')).input, undefined)
  assert.deepEqual(store.catalog.resolveModel(`${ep.id}/demo`).input, ['text'])
  const route = `/endpoints/${ep.id}/limits`
  await api(route, 'PUT', { revision: 1, model: 'demo', limits: { tokenField: 'other' } }, 400)
  await api(route, 'PUT', { revision: 1, model: 'demo', limits: { protocol: 'custom-route' } }, 400)
  await api(route, 'PUT', {
    revision: 1,
    model: 'demo',
    limits: { input: 'image', tokenField: 'max_tokens', protocol: 'compatible' },
  })
  assert.deepEqual(store.catalog.resolveModel(`${ep.id}/demo`).input, ['text', 'image'])
  assert.partialDeepStrictEqual((await get('demo')).compatibility, { protocol: 'compatible', tokenField: 'max_tokens' })
  assert.equal((await get('vision')).compatibility.protocol, 'openrouter')
})

test('A test request cannot exceed its wire cap even if Pi allocates a separate native thinking budget', async (t) => {
  const { api, store } = await fixture(t)
  const model = 'anthropic/claude-opus-4-5'
  const { preset } = store.prompts.get('tavern')
  const p = store.prompts.create({ ...preset, completion: { reasoningEffort: 'high' } })
  const chat = store.start(1, { actors: [], muted: [] }, { promptPreset: p.id })
  await store.catalog.saveKey('anthropic', { apiKey: 'sk-test-native' })
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({}, { status: 400 }))
  const result = await api('/providers/test', 'POST', { mode: 'generate', model, worldId: 1, chatId: chat.id })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'PROBE_OUTPUT_LIMIT')
  assert.equal(fetch.mock.callCount(), 0)
  assert.equal(store.cursor(chat.id).revision, chat.revision)
})

test('A connection probe omits custom reasoning while preserving routing and the real generation policy', async (t) => {
  const { api, mock, store, host } = await fixture(t)
  const received: Record<string, unknown>[] = []
  mock.on('request', async (req, res) => {
    let body = ''
    for await (const part of req.setEncoding('utf8')) body += part
    received.push(JSON.parse(body))
    assert.equal(req.headers['x-local'], 'route-a')
    const chunk = { choices: [{ index: 0, delta: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }] }
    res
      .writeHead(200, { 'content-type': 'text/event-stream' })
      .end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`)
  })
  const body = { reasoning: { max_tokens: 1024 }, provider: { order: ['local'] } }
  const endpoint = await api(
    '/endpoints',
    'POST',
    { name: 'Router', baseUrl: host, auth: 'none', protocol: 'openrouter', headers: { 'X-Local': 'route-a' }, body },
    201,
  )
  const model = `${endpoint.id}/demo`
  const preset = store.prompts.create({ ...store.prompts.get('tavern').preset, generation: { maxTokens: 4096 } })
  const chat = store.start(1, { actors: [], muted: [] }, { promptPreset: preset.id })
  const request = (mode: string, expected = 200) =>
    api(
      '/providers/test',
      'POST',
      { model, mode, ...(mode !== 'connect' && { worldId: 1, chatId: chat.id }) },
      expected,
    )
  assert.equal((await request('check')).output, 4096)
  assert.equal(received.length, 0)
  const probe = await request('connect')
  assert.equal(probe.ok, true)
  assert.ok(probe.adjustments.some((change: { field: string }) => change.field === 'reasoning'))
  assert.deepEqual(received[0]?.provider, body.provider)
  assert.equal(received[0]?.reasoning, undefined)
  assert.equal(received[0]?.max_tokens, 128)
  const refused = await request('generate', 400)
  assert.match(refused.error, /512/)
  assert.equal(received.length, 1)
  await new ChatSession(store, chat).ask(model, 'Question')
  assert.equal(received.length, 2)
  assert.deepEqual(received[1]?.reasoning, body.reasoning)
  assert.equal(received[1]?.max_tokens, 4096)
  assert.deepEqual(store.catalog.endpoints.endpoint(endpoint.id).body, body)
})
