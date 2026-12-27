import './setup.ts'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { type TestContext, test } from 'node:test'
import { progress } from '../shared/generation.ts'
import { ChatStore } from '../src/chats/store.ts'
import { saveKey } from '../src/providers/models.ts'
import { createWorkspace } from '../src/server/workspace.ts'

const secret = /private-|fixture-key|mock\.invalid|\{\{noop\}\}/
const thinking = 'private-reasoning'

function stream(delta: { content?: string; reasoning_content?: string }, finish = 'stop') {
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
