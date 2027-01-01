import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { type FauxResponseFactory, fauxAssistantMessage } from '@earendil-works/pi-ai'
import { exportCompletion } from '../shared/prompt-exchange.ts'
import { ChatStore } from '../src/chats/store.ts'
import { translator } from '../src/i18n/index.ts'
import { completionSchema, generationCapabilities } from '../src/prompt/generation.ts'
import { importPreset } from '../src/prompt/import.ts'
import { discoverModels } from '../src/providers/discover.ts'
import { probeModel } from '../src/runtime/probe.ts'
import { ChatSession } from '../src/runtime/session.ts'
import { modelFixture } from './model-fixture.ts'

const install = modelFixture([{ id: 'thinking', reasoning: true }, { id: 'plain' }])
const ask = { type: 'ask', text: 'Hello' } as const

test('A buffered summary can request no reasoning without changing the low-effort conversation', async (t) => {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  t.after(() => store.close())
  const requests: Record<string, unknown>[] = []
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    requests.push(JSON.parse(String(init.body)))
    return Response.json({
      choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
    })
  })
  const endpoint = await store.catalog.endpoints.saveEndpoint({
    name: 'Gateway',
    baseUrl: 'https://mock.invalid/v1',
    protocol: 'compatible',
    auth: 'none',
    contextWindow: 200000,
    maxTokens: 30000,
  })
  const model = `${endpoint.id}/gateway-alias`
  const { preset } = store.prompts.get('tavern')
  const profile = store.prompts.create({
    ...preset,
    generation: { maxTokens: 30000 },
    completion: { reasoningEffort: 'low', showThoughts: true, stream: false },
  })
  const chat = store.start(1, { actors: [], muted: [] }, { promptPreset: profile.id })
  const session = new ChatSession(store, chat)
  await session.generate(model, {
    type: 'quiet',
    request: {
      mode: 'raw',
      messages: [{ role: 'user', content: 'Summarize the previous chapter.' }],
      reasoningEffort: 'none',
      maxTokens: 4096,
    },
  })
  await session.ask(model, ask.text)
  assert.deepEqual(
    requests.map((p) => [p.stream, p.reasoning_effort, p.include_reasoning, p.max_tokens]),
    [
      [false, 'none', false, 4096],
      [false, 'low', true, 30000],
    ],
  )
})

test('A declared reasoning budget survives exchange, preview and dispatch without leaking across models', async (t) => {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  t.after(() => store.close())
  const catalog = store.catalog
  const sent: Record<string, unknown>[] = []
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    if (!init.body)
      return Response.json({
        data: [
          { id: 'budget', reasoning: { supports_max_tokens: true, supported_efforts: ['low', 'high'] } },
          { id: 'effort', supports_reasoning: true },
        ],
      })
    sent.push(JSON.parse(String(init.body)))
    return Response.json({
      choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
    })
  })
  const endpoint = await catalog.endpoints.saveEndpoint({
    name: 'Reasoning',
    baseUrl: 'https://mock.invalid/v1',
    protocol: 'openrouter',
    auth: 'none',
    contextWindow: 65536,
    maxTokens: 8192,
  })
  const signal = new AbortController().signal
  await discoverModels(catalog, endpoint.id, signal)
  const model = `${endpoint.id}/budget`
  const caps = generationCapabilities(catalog.resolveModel(model))
  assert.equal(caps.supportsReasoningBudget, true)
  assert.deepEqual(caps.reasoningLevels, ['low', 'high'])
  assert.equal(completionSchema.safeParse({ reasoningMaxTokens: 12, reasoningEffort: 'low' }).success, false)
  const { preset } = importPreset({ main_prompt: 'Start', reasoning_max_tokens: 1024, show_thoughts: false })
  assert.equal(importPreset(exportCompletion(preset)).preset.completion?.reasoningMaxTokens, 1024)
  const selected = store.prompts.create(preset)
  const chat = store.start(1, { actors: [], muted: [] }, { promptPreset: selected.id })
  const session = new ChatSession(store, chat)
  const target = { model, worldId: 1, chatId: chat.id }
  const tEn = translator(() => 'en')
  await assert.rejects(probeModel(store, { ...target, mode: 'generate' }, signal, tEn), { code: 'PROBE_OUTPUT_LIMIT' })
  assert.equal(sent.length, 0)
  const expected = { max_tokens: 1024, exclude: true }
  const preview = session.preview(model, ask)
  assert.deepEqual(preview.requestParams?.reasoning, expected)
  await session.ask(model, ask.text)
  assert.deepEqual(sent[0]?.reasoning, expected)
  assert.equal(sent[0]?.reasoning_effort, undefined)
  const raw = {
    type: 'quiet' as const,
    request: {
      mode: 'raw' as const,
      messages: [{ role: 'user' as const, content: 'Summarize this passage.' }],
      reasoningEffort: 'none' as const,
      maxTokens: 128,
    },
  }
  // This endpoint only accepts low and high. Do not turn the opt-out into an enabled level.
  assert.deepEqual(session.preview(model, raw).requestParams?.reasoning, { exclude: true })
  await session.generate(model, raw)
  assert.deepEqual(sent[1]?.reasoning, { exclude: true })
  assert.deepEqual(session.preview(model, ask).requestParams?.reasoning, expected)
  const unsupported = session.preview(`${endpoint.id}/effort`, ask)
  assert.ok(unsupported.unsupportedGeneration.includes('reasoningMaxTokens'))
  assert.deepEqual(unsupported.requestParams?.reasoning, { exclude: true })
  const next = { ...preset, generation: { maxTokens: 1024 } }
  await assert.rejects(session.previewAsync(model, ask, undefined, next), { code: 'REASONING_BUDGET_EXCEEDED' })
  await catalog.endpoints.saveEndpoint({ ...endpoint, body: { reasoning: { effort: 'low' } } }, endpoint)
  const overridden = session.preview(model, ask)
  assert.ok(overridden.unsupportedGeneration.includes('reasoningMaxTokens'))
  assert.deepEqual(overridden.requestParams?.reasoning, { effort: 'low', exclude: true })
})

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
    protocol: 'compatible',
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

test('OpenRouter uses nested controls and keeps transport selection independent of model aliases', async (t) => {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  t.after(() => store.close())
  const sent: Record<string, unknown>[] = []
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)))
    return Response.json({
      choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
    })
  })
  const profile = await store.catalog.endpoints.saveEndpoint({
    name: 'Router',
    baseUrl: 'https://openrouter.ai/api/v1',
    auth: 'none',
    contextWindow: 65536,
    maxTokens: 8192,
    body: { reasoning: { enabled: true } },
  })
  const name = `${profile.id}/demo`
  const { preset } = store.prompts.get('tavern')
  const selected = store.prompts.create({ ...preset, completion: { reasoningEffort: 'medium', showThoughts: false } })
  const chat = store.start(1, { actors: [], muted: [] }, { promptPreset: selected.id })
  const session = new ChatSession(store, chat)
  const preview = session.preview(name, ask)
  await session.ask(name, ask.text)
  assert.equal(preview.sent.protocol, 'openrouter')
  assert.deepEqual(preview.requestParams!.reasoning, { enabled: true, effort: 'medium', exclude: true })
  assert.equal(preview.requestParams!.include_reasoning, undefined)
  assert.equal(preview.requestParams!.reasoning_effort, undefined)
  assert.deepEqual(sent, [{ ...preview.requestParams, messages: preview.messages }])
})

test('A budget-based native model keeps thinking and the final answer within the same ceiling', async (t) => {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  t.after(() => store.close())
  await store.catalog.saveKey('anthropic', { apiKey: 'sk-test-key' })
  const model = 'anthropic/claude-opus-4-5'
  const { preset } = store.prompts.get('tavern')
  const selected = store.prompts.create({
    ...preset,
    completion: { reasoningEffort: 'high' },
    generation: { maxTokens: 4096 },
  })
  const chat = store.start(1, { actors: [], muted: [] }, { promptPreset: selected.id })
  const session = new ChatSession(store, chat)
  const limits: number[] = []
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    const body = JSON.parse(String(init.body))
    limits.push(body.max_tokens, body.thinking.budget_tokens)
    return Response.json({ error: { message: 'synthetic rejection' } }, { status: 400 })
  })
  await assert.rejects(session.ask(model, ask.text), { code: 'MODEL_REQUEST_FAILED' })
  assert.equal(limits[0], 4096)
  assert.ok(limits[1]! >= 1024 && limits[1]! < limits[0]!)
  const next = { ...selected.preset, generation: { maxTokens: 512 } }
  await assert.rejects(session.previewAsync(model, ask, undefined, next), { code: 'MODEL_THINKING_BUDGET' })
  assert.equal(limits.length, 2)
})
