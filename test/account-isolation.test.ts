import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { z } from 'zod'
import { imageUrl } from '../shared/images.ts'
import { createVault } from '../src/providers/credentials.ts'
import { createCatalog } from '../src/providers/models.ts'
import { accountsFixture, type client, storage } from './accounts-fixture.ts'

const base = '/worlds/1/chats'
async function create(user: ReturnType<typeof client>, name: string) {
  const actor = await user.api('/characters', 'POST', { name, greeting: `${name} start` }, 201)
  const cursor = await user.api(base, 'POST', { roster: { actors: [actor.id], muted: [] }, options: {} }, 201)
  return { actor, cursor, path: `${base}/${cursor.id}` }
}

test('Identical world, chat and message IDs do not share users, assets, prompts, preferences or histories', async (t) => {
  const { admin, member, service } = await accountsFixture(t)
  try {
    const [a, b] = await Promise.all([create(admin, 'First'), create(member, 'Second')])
    assert.equal(a.cursor.id, b.cursor.id)
    assert.equal(a.cursor.leaf, b.cursor.leaf)
    assert.equal((await member.api(a.path)).messages[0].content, 'Second start')
    assert.equal((await admin.api(b.path)).messages[0].content, 'First start')
    assert.equal((await member.raw(`/characters/${a.actor.id}`)).ok, false)
    const bytes = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    )
    const upload = await admin.raw('/images', 'POST', bytes, { 'content-type': 'image/png' })
    assert.equal(upload.status, 201)
    const { url } = z.object({ url: imageUrl }).parse(await upload.json())
    const own = await admin.raw(url.slice(4))
    assert.match(own.headers.get('cache-control') ?? '', /no-store/)
    assert.deepEqual(Buffer.from(await own.arrayBuffer()), bytes)
    assert.equal((await member.raw(url.slice(4))).ok, false)
    await admin.api('/app-settings', 'PATCH', { language: 'en', temperature: 0.012 })
    assert.equal((await member.api('/app-settings')).language, 'zh')
    const theme = await admin.api(
      '/themes',
      'POST',
      { name: 'Private', css: '.test{color:red}', colorScheme: 'dark' },
      201,
    )
    assert.equal((await member.raw(`/themes/${theme.id}`)).ok, false)
    const prompt = await member.api(
      '/prompt-presets/import',
      'POST',
      { source: { main_prompt: 'private test', name: 'member preset' } },
      201,
    )
    assert.equal((await admin.raw(`/prompt-presets/${prompt.id}`)).ok, false)
    assert.doesNotMatch(await (await member.raw(`${a.path}/export?format=jsonl`)).text(), /First start/)
    assert.equal((await admin.raw('/app-settings', 'PATCH', { language: 'zh' }, { cookie: member.cookie })).status, 401)
    assert.equal((await admin.api('/app-settings')).language, 'en')
    await member.api(b.path, 'DELETE', { revision: b.cursor.revision })
    assert.equal((await admin.api(a.path)).messages[0].content, 'First start')
  } finally {
    await service.close()
  }
})

test('Independent Pi stores cannot read, delete or refresh another account’s credentials', async (t) => {
  const a = createVault(storage(t)),
    b = createVault(storage(t))
  const first = createCatalog(a),
    second = createCatalog(b)
  const token = (who: string) => ({
    type: 'oauth' as const,
    access: who,
    refresh: `${who}-refresh`,
    expires: Date.now() + 7200000,
  })
  try {
    await Promise.all([
      a.credentials.modify('openai', async () => token('first')),
      b.credentials.modify('openai', async () => token('second')),
    ])
    assert.notEqual(a.getDeviceId(), b.getDeviceId())
    assert.equal((await first.models.getAuth('openai'))?.auth.apiKey, 'first')
    assert.equal((await second.models.getAuth('openai'))?.auth.apiKey, 'second')
    await first.models.logout('openai')
    assert.equal((await second.models.getAuth('openai'))?.auth.apiKey, 'second')
    await Promise.all([
      first.saveKey('deepseek', { apiKey: 'private-A' }),
      second.saveKey('deepseek', { apiKey: 'private-B' }),
    ])
    assert.equal((await first.providerConfig('deepseek')).apiKey, 'private-A')
    assert.equal((await second.providerConfig('deepseek')).apiKey, 'private-B')
    assert.equal(first.redactKeys('private-A private-B'), '*** private-B')
    assert.equal(second.redactKeys('private-A private-B'), 'private-A ***')
  } finally {
    await a.close()
    await b.close()
  }
})

test('A shared connection exposes only named models, never an administrator key, headers or arbitrary routes', async (t) => {
  const { admin, member, service } = await accountsFixture(t)
  const calls: { model: string; auth?: string; extra?: string; scope?: string }[] = []
  const mock = createServer(async (req, res) => {
    let content = ''
    for await (const chunk of req) content += chunk
    const body = JSON.parse(content)
    calls.push({
      model: body.model,
      auth: req.headers.authorization,
      extra: String(req.headers['x-private']),
      scope: body.session_id,
    })
    const chunk = {
      id: 'test',
      object: 'chat.completion.chunk',
      model: 'approved/v1',
      created: 1,
      choices: [{ index: 0, delta: { role: 'assistant', content: 'Answer' }, finish_reason: 'stop' }],
    }
    res
      .writeHead(200, { 'content-type': 'text/event-stream' })
      .end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`)
  })
  mock.listen(0, '127.0.0.1')
  await once(mock, 'listening')
  const address = mock.address()
  assert.ok(address && typeof address === 'object')
  try {
    const secret = 'private-owner-key'
    const payload = {
      name: 'private-upstream',
      baseUrl: `http://127.0.0.1:${address.port}/api`,
      apiKey: secret,
      headers: { 'X-Private': 'private-header' },
      body: { hint: 'private-config' },
    }
    const endpoint = await admin.api('/endpoints', 'POST', payload, 201)
    await member.api('/endpoints', 'POST', payload, 400)
    const permission = { name: 'Published', endpoint: endpoint.id, revision: endpoint.revision, model: 'approved/v1' }
    await member.api('/admin/models', 'POST', permission, 403)
    const grant = await admin.api('/admin/models', 'POST', permission, 201)
    assert.deepEqual(Object.keys(grant).sort(), ['id', 'name'])
    const model = `shared/${grant.id}`
    const response = await member.api('/providers')
    assert.deepEqual(response.shared, [grant])
    assert.deepEqual(response.endpoints, [])
    const hidden = /private-owner-key|private-header|x-private|private-config|private-upstream|127\.0\.0\.1/i
    assert.doesNotMatch(JSON.stringify(response), hidden)
    await member.api(`/admin/models/${grant.id}`, 'DELETE', {}, 403)
    for (const blocked of [`${endpoint.id}/approved/v1`, `${model}/unapproved`, 'shared/bad']) {
      await member.api('/providers/test', 'POST', { model: blocked }, 400)
    }
    assert.equal(calls.length, 0)
    await member.api('/providers/test', 'POST', { model })
    await member.api('/app-settings', 'PATCH', { model })
    const { cursor, path } = await create(member, 'Member')
    const body = { operation: { type: 'ask', text: 'test request' }, revision: cursor.revision }
    const preview = await member.api(`${path}/prompt-preview`, 'POST', body)
    assert.doesNotMatch(JSON.stringify(preview), hidden)
    assert.equal(preview.requestParams, undefined)
    const probe = await member.api('/providers/test', 'POST', { model, mode: 'check', worldId: 1, chatId: cursor.id })
    assert.equal(probe.ok, true)
    assert.doesNotMatch(JSON.stringify(probe), hidden)
    const run = await member.api(`${path}/runs`, 'POST', body, 202)
    const stream = await member.raw(`${path}/runs/${run.id}/events`)
    const events = await stream.text()
    assert.match(events, /completed/)
    assert.doesNotMatch(events, hidden)
    assert.equal(calls.length, 2)
    for (const call of calls) {
      assert.equal(call.model, 'approved/v1')
      assert.equal(call.auth, `Bearer ${secret}`)
      assert.equal(call.extra, 'private-header')
    }
    const other = await create(admin, 'Admin')
    await admin.api(`${other.path}/runs/${run.id}`, 'GET', undefined, 404)
    assert.equal((await admin.raw(`${other.path}/runs/${run.id}/events`)).status, 204)
    assert.equal((await admin.api(other.path)).messages.length, 1)
    await admin.api(`/endpoints/${endpoint.id}`, 'DELETE', { revision: 1 }, 409)
    await admin.api(`/endpoints/${endpoint.id}/limits`, 'PUT', {
      revision: endpoint.revision,
      model: permission.model,
      limits: { lastAssistant: 'user', sampling: 'omit', efforts: ['low', 'high'] },
    })
    const caps = await member.api(`/providers/capabilities?model=${encodeURIComponent(model)}`)
    assert.deepEqual(caps.compatibility, {
      protocol: 'compatible',
      tokenField: 'max_tokens',
      lastAssistant: 'user',
      sampling: 'omit',
      efforts: ['low', 'high'],
    })
    assert.equal(caps.info, undefined)
    assert.doesNotMatch(JSON.stringify(caps), hidden)
    await admin.api(`/admin/models/${grant.id}`, 'DELETE')
    assert.deepEqual((await member.api('/providers')).shared, [])
    await member.api('/providers/test', 'POST', { model }, 400)
    assert.equal(calls.length, 2)
    await member.api('/app-settings', 'PATCH', { model: null })
  } finally {
    mock.closeAllConnections()
    mock.close()
    await service.close()
  }
})

test('Logging out closes an active stream without handing it to another login, and suspension cancels the job', {
  timeout: 15000,
}, async (t) => {
  const { admin, member, service, other } = await accountsFixture(t)
  const mock = createServer((req, res) => {
    req.resume()
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const event = {
      id: 'sample',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'demo',
      choices: [{ index: 0, delta: { role: 'assistant', content: 'partial reply' }, finish_reason: null }],
    }
    res.write(`data: ${JSON.stringify(event)}\n\n`)
  })
  mock.listen(0, '127.0.0.1')
  await once(mock, 'listening')
  try {
    const a = mock.address()
    assert.ok(a && typeof a === 'object')
    const endpoint = await admin.api(
      '/endpoints',
      'POST',
      { name: 'Stream', apiKey: 'test-only', baseUrl: `http://127.0.0.1:${a.port}/v1` },
      201,
    )
    const grant = await admin.api(
      '/admin/models',
      'POST',
      { endpoint: endpoint.id, revision: 1, name: 'Chat', model: 'demo' },
      201,
    )
    await member.api('/app-settings', 'PATCH', { model: `shared/${grant.id}` })
    const { cursor, path } = await create(member, 'Stream')
    const run = await member.api(
      `${path}/runs`,
      'POST',
      { revision: cursor.revision, operation: { type: 'ask', text: 'question' } },
      202,
    )
    const events = `${path}/runs/${run.id}/events`
    const response = await member.raw(events)
    const reader = response.body!.getReader()
    const decoder = new TextDecoder()
    let output = ''
    while (!output.includes('partial reply')) {
      const part = await reader.read()
      assert.equal(part.done, false)
      output += decoder.decode(part.value)
    }
    const stale = member.session.id
    await member.api('/access', 'DELETE')
    await assert.rejects(reader.read(), { name: 'AbortError' })
    await member.signIn(other.username)
    assert.equal(
      (await member.raw(`${events}?_session=${stale}`, 'GET', undefined, { 'x-nobot-session': stale })).status,
      401,
    )
    await admin.api(`/admin/accounts/${other.id}`, 'PATCH', { disabled: true })
    await member.api('/resume', 'GET', undefined, 401)
    await admin.api(`/admin/accounts/${other.id}`, 'PATCH', { disabled: false })
    await member.signIn(other.username)
    const chat = await member.api(path)
    assert.equal(chat.run, null)
    assert.equal(chat.messages.length, 1)
  } finally {
    mock.closeAllConnections()
    mock.close()
    await service.close()
  }
})
