import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { type FauxResponseFactory, fauxAssistantMessage } from '@earendil-works/pi-ai'
import { ChatStore } from '../src/chats/store.ts'
import { importPreset } from '../src/prompt/import.ts'
import { ChatSession } from '../src/runtime/session.ts'
import { modelFixture } from './model-fixture.ts'

const install = modelFixture([{ id: 'thinking', reasoning: true }, { id: 'plain' }])
const ask = { type: 'ask', text: 'Hello' } as const

test('A reused Pi agent takes its native thinking level from each saved preset revision', async (t) => {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  t.after(() => store.close())
  const mock = install(t)
  const { preset } = importPreset({ main_prompt: 'Start', reasoning_effort: 'high' })
  let saved = store.prompts.create(preset)
  const chat = store.start(1, { actors: [], muted: [] }, { promptPreset: saved.id })
  const session = new ChatSession(store, chat)
  const levels: (string | undefined)[] = []
  const reply: FauxResponseFactory = (_context, options) => {
    levels.push(options?.reasoning)
    return fauxAssistantMessage('OK')
  }
  mock.setResponses([reply, reply, reply, reply, reply])
  for (const effort of ['high', 'none', 'min', 'auto', 'low'] as const) {
    saved = store.prompts.update(saved.id, saved.revision, { ...preset, completion: { reasoningEffort: effort } })
    const model = effort === 'low' ? 'deepseek/plain' : 'deepseek/thinking'
    const preview = session.preview(model, ask)
    assert.equal(preview.unsupportedGeneration.includes('reasoningEffort'), model === 'deepseek/plain')
    await session.ask(model, ask.text)
  }
  assert.deepEqual(levels, ['high', undefined, 'minimal', undefined, undefined])
})

test('The compatible wire and preview use one preset effort, with explicit off distinct from auto', async (t) => {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  t.after(() => store.close())
  const sent: Record<string, unknown>[] = []
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)))
    const event = {
      id: 'ok',
      object: 'chat.completion.chunk',
      model: 'demo',
      created: 1,
      choices: [{ index: 0, delta: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
    }
    return new Response(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`, {
      headers: { 'content-type': 'text/event-stream' },
    })
  })
  const endpoint = await store.catalog.endpoints.saveEndpoint({
    name: 'Fixture',
    baseUrl: 'https://openrouter.ai/api/v1',
    auth: 'none',
    contextWindow: 65536,
    maxTokens: 8192,
    reasoning: true,
  })
  const model = `${endpoint.id}/demo`
  const { preset } = store.prompts.get('tavern')
  for (const completion of [
    { reasoningEffort: 'medium', showThoughts: true },
    { reasoningEffort: 'none', showThoughts: true },
    { reasoningEffort: 'auto' },
  ] as const) {
    const saved = store.prompts.create({ ...preset, completion })
    const chat = store.start(1, { actors: [], muted: [] }, { promptPreset: saved.id })
    const session = new ChatSession(store, chat)
    const view = session.preview(model, ask)
    await session.ask(model, ask.text)
    const payload = sent.at(-1)!
    assert.equal(payload.reasoning_effort, view.requestParams!.reasoning_effort)
    assert.equal(payload.include_reasoning, view.requestParams!.include_reasoning)
    assert.ok(!('reasoning' in payload) && !('thinking' in payload))
  }
  assert.deepEqual(
    sent.map((p) => [p.reasoning_effort, p.include_reasoning]),
    [
      ['medium', true],
      ['none', false],
      [undefined, undefined],
    ],
  )
})
