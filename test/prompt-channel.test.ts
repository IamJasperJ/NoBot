import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { type TestContext, test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { type BrowserContext, historyWindow } from '../shared/generation.ts'
import { pluginPanel, promptPermissions } from '../shared/plugins.ts'
import type { PromptStage } from '../shared/prompt-channel.ts'
import { ChatStore } from '../src/chats/store.ts'
import type { Delivery } from '../src/plugins/prompt-channel.ts'
import { createWorkspace } from '../src/server/workspace.ts'

const permissions = [...promptPermissions]
const panel = {
  title: 'Script',
  html: '<main></main>',
  start: 'preset' as const,
  permissions,
  filters: ['prompt' as const],
}
const denied = { code: 'PLUGIN_ACCESS_DENIED' }
const failed = { code: 'PLUGIN_PROMPT_FAILED' }
const ask = { type: 'ask' as const, text: 'test' }
const phase: PromptStage = { stage: 'context', speaker: 0, text: 'test', activated: [] }

async function setup(t: TestContext, size = 1, group = false) {
  const workspace = createWorkspace(new ChatStore(new DatabaseSync(':memory:')))
  t.after(() => workspace.close())
  const { app, store, plugins, panels } = workspace
  const preset = store.prompts.create(store.prompts.get('tavern').preset, {
    scripts: [{ name: 'test', content: 'void 0' }],
  })
  const actors = group ? ['One', 'Two'].map((name) => store.characters.create({ name }).id) : []
  const chat = store.start(
    1,
    { actors, muted: [] },
    { model: 'compatible/test', promptPreset: preset.id, mode: 'all' },
    null,
    Array.from({ length: size }, (_, i) => ({
      role: i % 2 ? 'user' : 'assistant',
      text: `marker-${i}`,
      timestamp: i + 1,
    })),
  )
  for (const id of ['trusted', 'untrusted']) {
    await plugins.register(
      { id, name: id, apiVersion: 1, version: '1' },
      async () => ({
        activate(api) {
          api.panel(panel)
        },
      }),
      id === 'trusted',
    )
    await plugins.update(id, { enabled: true, revision: 0, values: {} })
  }
  const path = `http://localhost/api/worlds/1/chats/${chat.id}`
  const channel = '/plugins/trusted/prompt-channel'
  const auth = { token: panels.open(chat, 'trusted', 1, permissions, preset.id).token, revision: chat.revision }
  const call = (route: string, body: unknown, signal?: AbortSignal) =>
    app.request(path + route, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-nobot': '1' },
      body: JSON.stringify(body),
      signal,
    })
  async function open() {
    const response = await call(channel, auth)
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    const { id } = (await response.json()) as { id: string }
    const browser: BrowserContext = { isMobile: false, projection: { tokens: [auth.token], channel: id } }
    const poll = (reply?: unknown, signal?: AbortSignal) => call(`${channel}/${id}`, { ...auth, reply }, signal)
    const read = async (reply?: unknown) => {
      const res = await poll(reply)
      assert.equal(res.status, 200)
      assert.equal(res.headers.get('cache-control'), 'no-store')
      return (await res.json()) as Delivery
    }
    return { id, browser, poll, read, claim: () => panels.context(chat, ask, browser)! }
  }
  return { ...workspace, chat, preset, auth, channel, open, call, path }
}

test('Prompt channels require a direct preset grant, all read permissions and a single-use ticket', async (t) => {
  assert.equal(pluginPanel.safeParse({ ...panel, start: undefined }).success, false)
  assert.equal(pluginPanel.safeParse({ ...panel, permissions: ['messages.read', 'preset.read'] }).success, false)
  const { panels, preset, chat, auth, open, channel, call } = await setup(t, historyWindow + 4)
  assert.throws(() => panels.open(chat, 'untrusted', 1, permissions), denied)
  const partial = panels.open(chat, 'trusted', 1, ['messages.read', 'preset.read'], preset.id)
  assert.equal((await call(channel, { ...auth, token: partial.token })).status, 400)
  const read = (token: string) =>
    call('/plugins/trusted/data', {
      token,
      revision: chat.revision,
      op: 'messages.read',
      args: { limit: historyWindow, outline: true },
    })
  assert.equal((await read(partial.token)).status, 400)
  const outline = await read(auth.token)
  assert.equal(outline.status, 200)
  assert.partialDeepStrictEqual(await outline.json(), { result: { earlier: 'auau' } })
  const ticket = await open()
  assert.throws(
    () => panels.context(chat, ask, { isMobile: false, projection: { channel: ticket.id, tokens: [partial.token] } }),
    denied,
  )
  assert.equal((await call(`${channel}/${ticket.id}`, { ...auth, token: partial.token })).status, 400)
  const context = ticket.claim()
  assert.equal(context.windowStart, 5)
  assert.throws(ticket.claim, denied)
  assert.doesNotMatch(JSON.stringify(context), new RegExp(`${ticket.id}|${auth.token}`))
  panels.finish(context)
  assert.equal((await ticket.poll()).status, 400)
  assert.throws(ticket.claim, denied)
})

test('One long-poll chain serves both prompt phases and subsequent speakers without losing frame identity', async (t) => {
  const { panels, open } = await setup(t)
  const ticket = await open()
  let reading = ticket.read()
  await setImmediate()
  const context = ticket.claim()
  const signal = new AbortController().signal
  const ids = new Set<string>()
  for (const speaker of [0, 1]) {
    const stages: PromptStage[] = [
      { ...phase, speaker },
      { stage: 'prompt', speaker, messages: [{ role: 'user', content: 'test' }], params: { temperature: 1 } },
    ]
    for (const stage of stages) {
      const pending = context.promptFilter!(stage, signal)
      const frame = await reading
      assert.ok('id' in frame)
      assert.deepEqual(frame.value, stage)
      assert.ok(!ids.has(frame.id))
      ids.add(frame.id)
      const value =
        stage.stage === 'context'
          ? { stage: 'context', user: 'next' }
          : { stage: 'prompt', edits: [], controls: { temperature: 0.5 } }
      reading = ticket.read({ id: frame.id, value })
      assert.deepEqual(await pending, value)
    }
  }
  panels.finish(context)
  assert.deepEqual(await reading, { done: true })
  assert.equal((await ticket.poll()).status, 400)
})

test('Invalid replies, repeated reads and explicit refusal fail closed without echoing script-supplied data', async (t) => {
  const { open } = await setup(t)
  for (const value of [
    null,
    undefined,
    { stage: 'prompt', edits: [] },
    { stage: 'context', model: 'private-control' },
  ]) {
    const ticket = await open()
    const pending = ticket.claim().promptFilter!(phase, new AbortController().signal)
    const frame = await ticket.read()
    assert.ok('id' in frame)
    const failure = assert.rejects(pending, failed)
    const response = await ticket.poll(value === undefined ? undefined : { id: frame.id, value })
    assert.equal(response.status, value === null ? 200 : 400)
    assert.doesNotMatch(await response.text(), /private-control/)
    await failure
    assert.equal((await ticket.poll()).status, 400)
  }
  const ticket = await open()
  const pending = ticket.claim().promptFilter!(phase, new AbortController().signal)
  const frame = await ticket.read()
  assert.ok('id' in frame)
  const failure = assert.rejects(pending, failed)
  assert.equal((await ticket.poll({ id: randomUUID(), value: { stage: 'context' } })).status, 400)
  await failure
})

test('Auto turns advance only on commit and recalculate the public history boundary', async (t) => {
  const { chat, panels, store, open } = await setup(t, historyWindow, true)
  const ticket = await open()
  const context = panels.context(chat, { type: 'auto', count: 2 }, ticket.browser)!
  const signal = AbortSignal.timeout(5000)
  assert.equal(context.windowStart, undefined)
  const first = context.promptFilter!({ stage: 'prompt', speaker: 0, messages: [], params: {}, final: true }, signal)
  const frame = await ticket.read()
  assert.ok('id' in frame)
  assert.equal(frame.revision, chat.revision)
  const reading = ticket.read({ id: frame.id, value: { stage: 'prompt', edits: [] } })
  await first
  const { cursor } = store.play.append(chat, { kind: 'player', text: 'Another turn' })
  context.afterCommit!(cursor.revision)
  assert.equal(context.windowStart, 2)
  const next = context.promptFilter!(phase, signal)
  const active = await reading
  assert.ok('id' in active)
  assert.equal(active.revision, cursor.revision)
  const failure = assert.rejects(next, failed)
  store.configure(cursor, { title: 'Intervening external change' })
  assert.equal((await ticket.poll({ id: active.id, value: { stage: 'context' } })).status, 409)
  await failure
})

test('Pending prompt callbacks end on cancellation, reader disconnect, revocation and version changes', async (t) => {
  for (const reason of ['abort', 'disconnect', 'revoked', 'selection', 'instance', 'preset', 'chat']) {
    await t.test(reason, async (t) => {
      const { open, panels, auth, preset, chat, store, plugins } = await setup(t)
      const ticket = await open()
      const context = ticket.claim()
      const controller = new AbortController()
      if (reason === 'disconnect') {
        const pending = ticket.poll(undefined, controller.signal)
        await setImmediate()
        controller.abort()
        assert.deepEqual(await (await pending).json(), { done: true })
        await assert.rejects(context.promptFilter!(phase, new AbortController().signal), denied)
      } else {
        const pending = context.promptFilter!(phase, controller.signal)
        const failure = assert.rejects(pending, failed)
        const frame = await ticket.read()
        assert.ok('id' in frame)
        if (reason === 'abort') controller.abort()
        if (reason === 'revoked') panels.revoke(auth.token, 1, chat.id, 'trusted')
        if (reason === 'selection') store.activate(1, null)
        if (reason === 'instance') await plugins.update('trusted', { revision: 1, enabled: false, values: {} })
        if (reason === 'preset') store.prompts.update(preset.id, preset.revision, { ...preset.preset, name: 'Changed' })
        if (reason === 'chat') store.configure(chat, { title: 'Changed' })
        assert.notEqual((await ticket.poll({ id: frame.id, value: { stage: 'context' } })).status, 200)
        await failure
      }
      assert.throws(ticket.claim, denied)
    })
  }
})

test('Short-lived tickets are bounded, unanswered frames expire and heartbeats do not extend delivery', async (t) => {
  const { open, call, channel, auth } = await setup(t)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (let i = 0; i < 8; i++) await open()
  assert.equal((await call(channel, auth)).status, 409)
  t.mock.timers.tick(15_000)
  const ticket = await open()
  const context = ticket.claim()
  const heartbeat = ticket.read()
  await setImmediate()
  t.mock.timers.tick(15_000)
  assert.deepEqual(await heartbeat, { waiting: true })
  const failure = assert.rejects(context.promptFilter!(phase, new AbortController().signal), {
    code: 'PLUGIN_PROMPT_TIMEOUT',
  })
  const frame = await ticket.read()
  assert.ok('id' in frame)
  t.mock.timers.tick(15_000)
  await failure
  assert.equal((await ticket.poll()).status, 400)
})

test('Synchronous job rejection closes the claimed channel without a run or any public frame', async (t) => {
  const { open, call, chat, jobs } = await setup(t)
  const ticket = await open()
  const reader = ticket.read()
  await setImmediate()
  const res = await call('/runs', {
    operation: ask,
    revision: chat.revision,
    browser: ticket.browser,
    expectedModel: 'compatible/other',
  })
  assert.equal(res.status, 409)
  assert.deepEqual(await reader, { done: true })
  assert.deepEqual(jobs.pendingRuns(), [])
})

test('Preview and group runs share staged projection without leaking a frame through public events', {
  timeout: 10000,
}, async (t) => {
  const { open, auth, app, call, chat, path, store, jobs } = await setup(t, 1, true)
  const captured: string[] = []
  const secret = 'sk-test-channel-secret'
  await store.catalog.saveKey('compatible', { apiKey: secret, baseUrl: 'http://127.0.0.1:1/v1' })
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    captured.push(String(init.body))
    const event = {
      id: 'id',
      model: 'test',
      choices: [{ index: 0, delta: { role: 'assistant', content: 'Answer' }, finish_reason: 'stop' }],
    }
    return new Response(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`, {
      headers: { 'content-type': 'text/event-stream' },
    })
  })
  for (const preview of [true, false]) {
    const ticket = await open()
    let reading = ticket.read()
    const request = call(preview ? '/prompt-preview' : '/runs', {
      revision: chat.revision,
      operation: ask,
      browser: ticket.browser,
    })
    const ids = [auth.token, ticket.id, secret, 'channel-edit']
    let events: Promise<string> | undefined
    if (!preview) {
      const res = await request
      assert.equal(res.status, 202)
      const response = (await res.json()) as { id: string }
      assert.doesNotMatch(JSON.stringify(response), new RegExp(ids.join('|')))
      events = (await app.request(`${path}/runs/${response.id}/events`)).text()
    }
    for (let speaker = 0; speaker < (preview ? 1 : 2); speaker++) {
      const context = await reading
      assert.ok('id' in context)
      assert.equal(context.value.stage, 'context')
      assert.equal(context.value.speaker, speaker)
      const prompt = await ticket.read({ id: context.id, value: { stage: 'context' } })
      assert.ok('id' in prompt)
      assert.equal(prompt.value.stage, 'prompt')
      assert.equal(prompt.value.speaker, speaker)
      ids.push(prompt.id, context.id)
      assert.doesNotMatch(JSON.stringify(prompt), new RegExp([auth.token, ticket.id, secret].join('|')))
      const index = prompt.value.messages.findIndex((m) => m.role === 'user' && m.content?.includes('test'))
      assert.ok(index >= 0)
      reading = ticket.read({
        id: prompt.id,
        value: { stage: 'prompt', edits: [{ index, text: `channel-edit-${speaker}` }] },
      })
    }
    assert.deepEqual(await reading, { done: true })
    if (preview) {
      const res = await request
      assert.equal(res.status, 200)
      assert.match(await res.text(), /channel-edit-0/)
      assert.equal(captured.length, 0)
    } else {
      const sse = await events
      assert.ok(sse)
      assert.match(sse, /completed/)
      assert.doesNotMatch(sse, new RegExp(ids.join('|')))
      assert.equal(captured.length, 2)
      assert.match(captured[0]!, /channel-edit-0/)
      assert.match(captured[1]!, /channel-edit-1/)
      assert.doesNotMatch(captured[1]!, /channel-edit-0/)
      assert.deepEqual(
        store.timeline.page(store.cursor(chat.id, 1)).map((m) => m.content),
        ['marker-0', 'test', 'Answer', 'Answer'],
      )
      assert.deepEqual(jobs.pendingRuns(), [])
    }
    assert.equal((await ticket.poll()).status, 400)
  }
})

test('A plugin deadline releases the generation slot without a provider call or persisted changes', {
  timeout: 10000,
}, async (t) => {
  const { open, call, chat, store, jobs } = await setup(t)
  await store.catalog.saveKey('compatible', { apiKey: 'sk-test', baseUrl: 'http://127.0.0.1:1/v1' })
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({}, { status: 400 }))
  t.mock.method(console, 'error', () => {})
  const ticket = await open()
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const wait = ticket.read()
  const res = await call('/runs', { revision: chat.revision, operation: ask, browser: ticket.browser })
  assert.equal(res.status, 202)
  const { id } = (await res.json()) as { id: string }
  const run = jobs.find(chat, id)!
  const frame = await wait
  assert.ok('id' in frame)
  assert.equal(jobs.current(chat)?.phase, 'writing')
  t.mock.timers.tick(15000)
  await run.finished
  assert.equal(run.state.phase, 'failed')
  assert.equal(run.state.diagnostic?.code, 'PLUGIN_PROMPT_TIMEOUT')
  assert.equal(fetch.mock.callCount(), 0)
  assert.deepEqual(store.cursor(chat.id, 1), chat)
  assert.equal(jobs.current(chat), undefined)
  assert.equal((await ticket.poll()).status, 400)
})

test('Panel grants stay in their original tab and are revoked on its own navigation', async (t) => {
  const { app, path, preset, chat } = await setup(t)
  const first = 'a'.repeat(32)
  const second = 'b'.repeat(32)
  const send = (tab: string, url: string, body?: unknown) =>
    app.request(url, {
      method: body ? 'POST' : 'GET',
      headers: { 'content-type': 'application/json', 'x-nobot-tab': tab },
      body: JSON.stringify(body),
    })
  const open = () => send(first, `${path}/plugins/trusted/grants`, { revision: 1, preset: preset.id, permissions })
  assert.equal((await open()).status, 400)
  for (const tab of [first, second]) assert.equal((await send(tab, 'http://localhost/api/resume')).status, 200)
  const result = await open()
  assert.equal(result.status, 200)
  const { token } = (await result.json()) as { token: string }
  const read = (tab: string) =>
    send(tab, `${path}/plugins/trusted/data`, {
      token,
      revision: chat.revision,
      op: 'messages.read',
      args: { limit: 1 },
    })
  const select = (tab: string, id: number | null) => send(tab, 'http://localhost/api/worlds/1/select', { chat: id })
  assert.equal((await read(second)).status, 400)
  assert.equal((await select(second, null)).status, 200)
  assert.equal((await read(first)).status, 200)
  assert.equal((await select(first, null)).status, 200)
  assert.equal((await select(first, chat.id)).status, 200)
  assert.equal((await read(first)).status, 400)
  assert.equal((await open()).status, 200)
})
