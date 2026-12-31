import './setup.ts'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { ChatStore } from '../src/chats/store.ts'
import { saveKey } from '../src/providers/models.ts'
import { GenerationQuality } from '../src/runtime/quality.ts'
import { createWorkspace } from '../src/server/workspace.ts'

test('Recent task quality is bounded, isolated by route and weighted only by known reasoning usage', () => {
  const quality = new GenerationQuality()
  const model = 'endpoint-a/name'
  const task = { model, phase: 'completed' } as const
  const windowSize = quality.summary(model).windowSize
  quality.record(task, [], 100, false)
  quality.record({ ...task, phase: 'cancelled' }, [{}], 200, false)
  assert.equal(quality.summary(model).count, 0)
  quality.record(
    task,
    [{ usage: { outputTokens: 100, reasoningTokens: 50 } }, { usage: { outputTokens: 400 } }],
    300,
    true,
  )
  quality.record(task, [{ usage: { outputTokens: 150, reasoningTokens: 0 } }], 100, false)
  assert.deepEqual(quality.summary(model), {
    windowSize,
    count: 2,
    failed: 0,
    empty: 0,
    clipped: 1,
    meanMs: 200,
    reasoningRatio: 0.2,
  })
  assert.equal(quality.summary('endpoint-b/name').count, 0)
  assert.equal(quality.summary('endpoint-a/other').count, 0)
  for (let i = 0; i < windowSize; i++) quality.record(task, [{}], 50, false)
  assert.deepEqual(quality.summary(model), {
    windowSize,
    count: windowSize,
    failed: 0,
    empty: 0,
    clipped: 0,
    meanMs: 50,
    reasoningRatio: undefined,
  })
  for (let i = 0; i < 40; i++) quality.record({ ...task, model: `endpoint-${i}/name` }, [{}], 100, false)
  assert.equal(quality.summary(model).count, 0)
})

test('A partial reply and a reasoning-only failure are counted once without retaining sensitive fields', async (t) => {
  const owner = createWorkspace(new ChatStore(new DatabaseSync(':memory:')))
  const other = createWorkspace(new ChatStore(new DatabaseSync(':memory:')))
  t.after(async () => {
    await owner.close()
    await other.close()
  })
  await saveKey('compatible', { apiKey: 'private-key', baseUrl: 'https://private.invalid/v1' })
  const model = 'compatible/test'
  const url = `http://localhost/api/providers/quality?model=${encodeURIComponent(model)}`
  let calls = 0
  t.mock.method(console, 'error', () => {})
  t.mock.method(globalThis, 'fetch', async () => {
    const first = ++calls === 1
    const delta = first ? { content: 'private-reply' } : { reasoning_content: 'private-reasoning' }
    const chunk = {
      choices: [{ index: 0, delta, finish_reason: first ? 'length' : 'stop' }],
      usage: {
        prompt_tokens: 12,
        completion_tokens: 8,
        completion_tokens_details: { reasoning_tokens: first ? 0 : 8 },
      },
    }
    return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
      headers: { 'content-type': 'text/event-stream' },
    })
  })
  const chat = owner.store.start(1, { actors: [], muted: [] }, { model })
  for (const phase of ['completed', 'failed']) {
    const run = owner.jobs.start(owner.store.cursor(chat.id, 1), { type: 'ask', text: 'private-message' })
    await run.finished
    assert.equal(run.state.phase, phase)
  }
  const summary = await (await owner.app.request(url)).json()
  assert.partialDeepStrictEqual(summary, { count: 2, clipped: 1, failed: 1, empty: 1, reasoningRatio: 0.5 })
  assert.doesNotMatch(JSON.stringify(summary), /private|compatible|test/)
  assert.partialDeepStrictEqual(await (await other.app.request(url)).json(), { count: 0 })
  assert.equal(calls, 2)
})
