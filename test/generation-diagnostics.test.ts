import './setup.ts'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { type TestContext, test } from 'node:test'
import { progress } from '../shared/generation.ts'
import { ChatStore } from '../src/chats/store.ts'
import { endpointInput } from '../src/providers/endpoints.ts'
import { saveKey } from '../src/providers/models.ts'
import { createWorkspace } from '../src/server/workspace.ts'

const secret = /private-|fixture-key|mock\.invalid|\{\{noop\}\}/
const thinking = 'private-reasoning'

function stream(delta: { content?: string; reasoning_content?: string; tool_calls?: unknown[] }, finish = 'stop') {
  const chunk = {
    id: 'private-request',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'test',
    choices: [{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: finish }],
  }
  const usage = {
    prompt_tokens: 20,
    prompt_tokens_details: { cached_tokens: 6 },
    completion_tokens: 9,
    completion_tokens_details: { reasoning_tokens: delta.reasoning_content ? 9 : 0 },
  }
  const frames = [chunk, { ...chunk, choices: [], usage }].map((part) => JSON.stringify(part))
  return new Response([...frames, '[DONE]'].map((frame) => `data: ${frame}\n\n`).join(''), {
    headers: { 'Content-Type': 'text/event-stream', 'x-request-id': 'private-header' },
  })
}

async function setup(t: TestContext, response: () => Response) {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  const service = createWorkspace(store)
  t.after(() => service.close())
  await saveKey('compatible', { apiKey: 'fixture-key', baseUrl: 'https://mock.invalid/v1' })
  const actor = store.characters.create({ name: 'Guide', greeting: 'private-history' })
  const chat = store.start(1, { actors: [actor.id], muted: [] }, { model: 'compatible/test' })
  const fetch = t.mock.method(globalThis, 'fetch', async () => response())
  const logs: string[] = []
  t.mock.method(console, 'error', (line: string) => logs.push(line))
  const follow = () => service.jobs.start(chat, { type: 'follow' })
  return { ...service, chat, fetch, logs, follow }
}

const failures = [
  { code: 'EMPTY_MODEL_REPLY', stage: 'response', response: () => stream({}) },
  { code: 'REASONING_ONLY_REPLY', stage: 'response', response: () => stream({ reasoning_content: thinking }) },
  { code: 'MODEL_OUTPUT_LIMIT', stage: 'response', response: () => stream({ reasoning_content: thinking }, 'length') },
  { code: 'MODEL_CONTENT_FILTERED', stage: 'response', response: () => stream({}, 'content_filter') },
  {
    code: 'MODEL_STREAM_INTERRUPTED',
    stage: 'response',
    response: () => stream({ content: 'private-partial' }, 'network_error'),
  },
  { code: 'EMPTY_MACRO_REPLY', stage: 'macros', response: () => stream({ content: '{{noop}}' }) },
  {
    code: 'MODEL_REQUEST_FAILED',
    stage: 'request',
    response: () => Response.json({ error: { message: 'private-body fixture-key' } }, { status: 429 }),
  },
]

for (const { code, stage, response } of failures) {
  test(`Follow failure ${code} is observable after reconnect without disclosure or retry`, async (t) => {
    const { app, store, chat, fetch, logs, follow } = await setup(t, response)
    const run = follow()
    await run.finished
    const snapshot = await app.request(`http://localhost/api/worlds/1/chats/${chat.id}/runs/${run.state.id}`)
    assert.equal(snapshot.status, 200)
    const state = progress.parse(await snapshot.json())
    assert.equal(state.phase, 'failed')
    assert.equal(state.saved, false)
    assert.deepEqual(store.cursor(chat.id, 1), chat)
    assert.equal(fetch.mock.callCount(), 1)
    assert.ok(state.error)
    const { diagnostic } = state
    assert.ok(diagnostic)
    const providerStatus = code === 'MODEL_REQUEST_FAILED' ? 429 : 200
    assert.partialDeepStrictEqual(diagnostic, { code, stage, request: 1, providerStatus })
    assert.ok(diagnostic.elapsedMs >= 0)
    assert.ok(diagnostic.model?.includes('test'))
    assert.equal(logs.length, 1)
    assert.partialDeepStrictEqual(JSON.parse(logs[0]!), {
      event: 'generation.failed',
      operation: 'follow',
      runId: state.id,
      ...diagnostic,
    })
    assert.doesNotMatch(JSON.stringify({ diagnostics: diagnostic, error: state.error, logs }), secret)
    if (code === 'REASONING_ONLY_REPLY') {
      assert.partialDeepStrictEqual(diagnostic, {
        inputTokens: 14,
        cacheRead: 6,
        outputTokens: 9,
        reasoningTokens: 9,
        textChars: 0,
        thinkingChars: thinking.length,
        stopReason: 'stop',
      })
    }
    if (code === 'EMPTY_MACRO_REPLY') {
      assert.partialDeepStrictEqual(diagnostic, { textChars: '{{noop}}'.length, finalChars: 0 })
    }
  })
}

test('Cancellation is quiet and a nonempty truncated reply stays available without another request', async (t) => {
  const { store, chat, fetch, logs, follow } = await setup(t, () => stream({ content: 'Part one' }, 'length'))
  const stopped = follow()
  stopped.stop()
  await stopped.finished
  assert.equal(stopped.state.phase, 'cancelled')
  assert.equal(stopped.state.diagnostic, undefined)
  assert.equal(fetch.mock.callCount(), 0)
  const run = follow()
  await run.finished
  assert.equal(run.state.phase, 'completed')
  assert.equal(run.state.saved, true)
  assert.equal(run.state.diagnostic, undefined)
  assert.equal(store.timeline.page(store.cursor(chat.id, 1)).at(-1)?.content, 'Part one')
  assert.equal(fetch.mock.callCount(), 1)
  assert.deepEqual(logs, [])
})

test('A failing speaker never inherits another response or saves part of a group turn', async (t) => {
  let first = true
  const { store, jobs, fetch, logs } = await setup(t, () => {
    if (!first) return Response.json({ error: { message: 'private-upstream' } }, { status: 503 })
    first = false
    return stream({ content: 'private-first-reply' })
  })
  store.preferences.update({ language: 'en' })
  const actors = ['One', 'Two'].map((name) => store.characters.create({ name }).id)
  const chat = store.start(1, { actors, muted: [] }, { mode: 'all', model: 'compatible/test' }, null)
  const run = jobs.start(chat, { type: 'ask', text: 'private-prompt' })
  await run.finished
  const { diagnostic, error } = run.state
  assert.equal(fetch.mock.callCount(), 2)
  assert.equal(diagnostic?.providerStatus, 503)
  assert.equal(diagnostic?.textChars ?? 0, 0)
  assert.equal(diagnostic?.outputTokens ?? 0, 0)
  assert.equal(run.state.saved, false)
  assert.deepEqual(store.cursor(chat.id, chat.worldId), chat)
  assert.doesNotMatch(JSON.stringify({ diagnostic, error, logs }), secret)
})

test('Non-streaming responses keep their actual status and separate invalid formats from filtered replies', async (t) => {
  const responses = [
    { choices: [{ message: { content: null }, finish_reason: 'content_filter' }] },
    { choices: [], error: 'private-format-error' },
  ]
  const { store, chat, jobs, fetch, logs } = await setup(t, () => Response.json(responses.shift(), { status: 201 }))
  const preset = store.prompts.create({ ...store.prompts.get('tavern').preset, completion: { stream: false } })
  const current = store.configure(chat, { promptPreset: preset.id })
  for (const code of ['MODEL_CONTENT_FILTERED', 'INVALID_COMPLETION']) {
    const run = jobs.start(current, { type: 'follow' })
    await run.finished
    assert.partialDeepStrictEqual(run.state.diagnostic, { code, stage: 'response', providerStatus: 201 })
    assert.doesNotMatch(JSON.stringify([run.state.error, ...logs]), secret)
  }
  assert.equal(fetch.mock.callCount(), 2)
})

test('First output and complete response use independent deadlines with no retry or partial save', async (t) => {
  for (const [phase, seconds, override] of [
    ['first', 120, false],
    ['buffered', 300, false],
    ['first', 7, true],
    ['buffered', 9, true],
  ] as const) {
    await t.test(`${phase} after ${seconds}s`, async (t) => {
      const streaming = phase === 'first'
      const { store, chat, jobs, fetch, logs } = await setup(t, () => {
        t.mock.timers.tick(seconds * 1000 - 1)
        assert.equal(run.state.phase, 'writing')
        t.mock.timers.tick(1)
        return streaming ? stream({ content: 'too late' }) : Response.json({ choices: [] })
      })
      const endpoint = await store.catalog.endpoints.saveEndpoint(
        endpointInput.parse({
          name: `Mock ${phase} ${seconds}`,
          baseUrl: 'https://mock.invalid',
          auth: 'none',
          timeouts: override ? { [phase]: seconds } : undefined,
        }),
      )
      const preset = store.prompts.create({ ...store.prompts.get('tavern').preset, completion: { stream: streaming } })
      const current = store.configure(chat, { promptPreset: preset.id, model: `${endpoint.id}/demo` })
      t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
      t.mock.method(performance, 'now', () => Date.now())
      const run = jobs.start(current, { type: 'follow' })
      await run.finished
      const state = progress.parse(run.state)
      const timeout = { phase, seconds }
      assert.equal(fetch.mock.callCount(), 1)
      assert.partialDeepStrictEqual(state.diagnostic, {
        code: 'GENERATION_TIMEOUT',
        timeout,
        elapsedMs: seconds * 1000,
        sent: { stream: streaming },
      })
      assert.deepEqual(JSON.parse(logs[0]!).timeout, timeout)
      assert.match(state.error!, streaming ? /首次流式输出/ : /非流式请求/)
      assert.ok(state.error!.includes(String(seconds)))
      assert.equal(state.saved, false)
      assert.deepEqual(store.cursor(chat.id), current)
    })
  }
})

test('A failed reply filter records only the received length and never saves the draft', async (t) => {
  const { store, chat, follow, logs } = await setup(t, () => stream({ content: 'private-result' }))
  store.hooks.use('reply', () => ' ')
  const run = follow()
  await run.finished
  assert.partialDeepStrictEqual(run.state.diagnostic, { code: 'INVALID_HOOK_RESULT', stage: 'filter', textChars: 14 })
  assert.equal(run.state.diagnostic?.finalChars, undefined)
  assert.doesNotMatch(JSON.stringify([run.state.error, run.state.diagnostic, ...logs]), secret)
  assert.deepEqual(store.cursor(chat.id, 1), chat)
})

test('A streamed tool envelope cannot reach deltas, reconnects, reply filters or stored history', async (t) => {
  const chunks = ['prose', '<', 'to', 'ol_', 'call', '>', 'private-arguments', '</tool_call>']
  const { chat, store, jobs, logs, fetch } = await setup(t, () => {
    const frames = chunks.map((content, index) =>
      JSON.stringify({
        choices: [{ index: 0, delta: { content }, finish_reason: index === chunks.length - 1 ? 'stop' : null }],
      }),
    )
    return new Response([...frames, '[DONE]'].map((frame) => `data: ${frame}\n\n`).join(''), {
      headers: { 'Content-Type': 'text/event-stream' },
    })
  })
  let filtered = false
  store.hooks.use('reply', ({ text }) => {
    filtered = true
    return text
  })
  const run = jobs.start(chat, { type: 'continue' })
  const events: string[] = []
  run.subscribe((e) => events.push(JSON.stringify(e)))
  await run.finished
  assert.equal(run.state.phase, 'failed')
  assert.partialDeepStrictEqual(run.state.diagnostic, {
    code: 'MODEL_TOOL_MARKUP',
    stage: 'response',
    textChars: chunks.join('').length,
    providerStatus: 200,
    stopReason: 'stop',
  })
  assert.equal(filtered, false)
  assert.equal(run.state.saved, false)
  assert.deepEqual(run.state.drafts, [])
  assert.doesNotMatch(JSON.stringify([...events, ...logs, run.state]), /private-arguments|<tool_call>/)
  assert.equal(fetch.mock.callCount(), 1)
  assert.deepEqual(store.cursor(chat.id, 1), chat)
})

test('A malformed native tool call from the provider is rejected before dispatch or another model request', async (t) => {
  const call = {
    index: 0,
    type: 'function',
    id: 'call_1',
    function: { name: 'lookup', arguments: '{"private-param":' },
  }
  const { store, chat, follow, logs, fetch } = await setup(t, () => stream({ tool_calls: [call] }, 'tool_calls'))
  let executed = false
  store.hooks.registerTool({
    name: 'lookup',
    description: 'Run a test lookup.',
    parameters: { type: 'object' },
    execute() {
      executed = true
      return 'done'
    },
  })
  const run = follow()
  await run.finished
  assert.equal(run.state.phase, 'failed')
  assert.partialDeepStrictEqual(run.state.diagnostic, {
    code: 'MODEL_INVALID_TOOL_CALL',
    stage: 'response',
    providerStatus: 200,
  })
  assert.equal(executed, false)
  assert.equal(fetch.mock.callCount(), 1)
  assert.doesNotMatch(JSON.stringify([run.state, ...logs]), secret)
  assert.deepEqual(store.cursor(chat.id, 1), chat)
})

test('A malformed sibling in a non-streamed response cannot be committed as a swipe', async (t) => {
  const { store, chat, jobs, logs, fetch } = await setup(t, () =>
    Response.json({
      choices: [
        { index: 0, message: { content: 'First reply' }, finish_reason: 'stop' },
        { index: 1, message: { content: '<function_call>private-tool</function_call>' }, finish_reason: 'stop' },
      ],
    }),
  )
  const preset = store.prompts.create({ ...store.prompts.get('tavern').preset, completion: { n: 2, stream: false } })
  const current = store.configure(chat, { promptPreset: preset.id })
  const run = jobs.start(current, { type: 'ask', text: 'question' })
  await run.finished
  assert.equal(run.state.phase, 'failed')
  assert.equal(run.state.diagnostic?.code, 'MODEL_TOOL_MARKUP')
  assert.doesNotMatch(JSON.stringify([run.state, ...logs]), secret)
  assert.equal(fetch.mock.callCount(), 1)
  assert.deepEqual(store.cursor(chat.id, 1), current)
})

test('Model compatibility rejections are actionable without logging or replaying untrusted response bodies', async (t) => {
  const failures = [
    [
      'This model does not support assistant message prefill. The conversation must end with a user message.',
      'MODEL_ASSISTANT_END',
      'user',
    ],
    ['temperature: range: 0..1', 'MODEL_TEMPERATURE_RANGE', '0'],
    ['`top_p` is deprecated for this model.', 'MODEL_PARAMETER_UNSUPPORTED', 'top_p'],
    ['level "medium" not supported, valid levels: max, high, low, none', 'MODEL_REASONING_LEVELS', 'high'],
    ['Unrecognized model setting.', 'MODEL_REQUEST_FAILED', '模型服务'],
  ] as const
  let i = 0
  const { follow, fetch, logs } = await setup(t, () =>
    Response.json({ error: { message: `${failures[i++]![0]} (private-body fixture-key)` } }, { status: 400 }),
  )
  for (const [, code, marker] of failures) {
    const job = follow()
    await job.finished
    assert.equal(job.state.diagnostic?.code, code)
    assert.ok(job.state.error?.includes(marker), job.state.error)
    assert.doesNotMatch(JSON.stringify({ state: job.state, logs }), secret)
  }
  assert.equal(fetch.mock.callCount(), failures.length)
})

test('Transport diagnostics count split SSE frames and distinguish a missing delta from a missing answer', async (t) => {
  const value = {
    choices: [{ index: 0, message: { content: 'private-text 🌍', role: 'assistant' }, finish_reason: 'stop' }],
  }
  const bytes = new TextEncoder().encode(`: ping\r\n\r\ndata: ${JSON.stringify(value)}\r\n\r\ndata: [DONE]\r\n\r\n`)
  const { follow, logs } = await setup(
    t,
    () =>
      new Response(
        new ReadableStream({
          start(controller) {
            for (const byte of bytes) controller.enqueue(Uint8Array.of(byte))
            controller.close()
          },
        }),
        { headers: { 'content-type': 'text/event-stream' } },
      ),
  )
  const run = follow()
  await run.finished
  assert.partialDeepStrictEqual(run.state.diagnostic!, {
    code: 'MODEL_TEXT_UNREADABLE',
    textChars: 0,
    providerStatus: 200,
    sent: { protocol: 'compatible', stream: true, prefix: false },
    received: {
      format: 'sse',
      textDeltas: 1,
      textChars: 'private-text 🌍'.length,
      visible: true,
      invalidEvents: 0,
    },
  })
  assert.doesNotMatch(JSON.stringify([run.state, logs]), secret)
})

test('A buffered response to a stream request reports the actual format without exposing reasoning', async (t) => {
  const { follow, logs, fetch } = await setup(t, () =>
    Response.json({
      choices: [
        { index: 0, message: { role: 'assistant', content: null, reasoning_content: thinking }, finish_reason: 'stop' },
      ],
    }),
  )
  const run = follow()
  await run.finished
  assert.equal(fetch.mock.callCount(), 1)
  assert.partialDeepStrictEqual(run.state.diagnostic!, {
    code: 'REASONING_ONLY_REPLY',
    providerStatus: 200,
    sent: { stream: true },
    received: { format: 'json', thinkingDeltas: 1, textDeltas: 0, thinkingChars: thinking.length, finish: 'stop' },
  })
  assert.doesNotMatch(JSON.stringify([run.state, logs]), secret)
})

test('Malformed and interrupted event streams never commit text or retry a request', async (t) => {
  for (const [wire, code] of [
    ['data: {"private-truncated":\n\n', 'INVALID_COMPLETION'],
    ['data: {"choices":[{"index":0,"delta":{"content":"private-partial"}}]}\n\n', 'MODEL_STREAM_INTERRUPTED'],
  ] as const) {
    await t.test(code, async (t) => {
      const { follow, logs, fetch, store, chat } = await setup(
        t,
        () => new Response(wire, { headers: { 'content-type': 'text/event-stream' } }),
      )
      const run = follow()
      await run.finished
      assert.equal(run.state.phase, 'failed')
      assert.equal(run.state.diagnostic?.code, code)
      assert.equal(fetch.mock.callCount(), 1)
      assert.deepEqual(store.cursor(chat.id), chat)
      assert.doesNotMatch(JSON.stringify([run.state, logs]), secret)
    })
  }
})

test('Provider transport failures preserve a safe cause before the SDK wraps fetch errors', async (t) => {
  const cases = [
    ['UND_ERR_CONNECT_TIMEOUT', 'MODEL_CONNECT_TIMEOUT'],
    ['EAI_AGAIN', 'MODEL_DNS_FAILED'],
    ['ECONNREFUSED', 'MODEL_CONNECTION_REFUSED'],
    ['ECONNRESET', 'MODEL_CONNECTION_CLOSED'],
    ['ERR_TLS_CERT_ALTNAME_INVALID', 'MODEL_TLS_FAILED'],
    ['private-unknown', 'MODEL_REQUEST_FAILED'],
  ] as const
  let code: string
  const { follow, fetch, logs } = await setup(t, () => {
    throw new TypeError('private-url', { cause: Object.assign(new Error('private-message'), { code }) })
  })
  for (const [network, expected] of cases) {
    code = network
    const run = follow()
    await run.finished
    assert.equal(run.state.diagnostic?.code, expected)
    assert.equal(run.state.diagnostic?.providerStatus, undefined)
    assert.doesNotMatch(JSON.stringify([run.state, logs]), secret)
  }
  assert.equal(fetch.mock.callCount(), cases.length)
})
