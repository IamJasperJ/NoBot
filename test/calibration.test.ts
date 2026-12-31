import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { ChatStore } from '../src/chats/store.ts'
import { TokenCalibration } from '../src/prompt/calibration.ts'
import type { PromptReport } from '../src/prompt/compile.ts'
import { endpointInput } from '../src/providers/endpoints.ts'
import { ChatSession } from '../src/runtime/session.ts'

test('Calibration requires stable, independent local measurements and disables itself on drift', () => {
  const samples = new TokenCalibration()
  const sample = (i: number) =>
    samples.forRequest('A').observe({
      usage: { inputTokens: i, cacheRead: 5000, cacheWrite: 0, outputTokens: 30 },
      tokens: 10000,
      tokenSource: 'local',
    } as PromptReport)
  for (let i = 0; i < 5; i++) sample(2000)
  assert.equal(samples.forRequest('A').adjustment, undefined)
  sample(2100)
  assert.deepEqual(samples.forRequest('A').adjustment, { factor: 0.85, samples: 6 })
  assert.equal(samples.forRequest('B').adjustment, undefined)
  sample(6000)
  assert.equal(samples.forRequest('A').adjustment, undefined)
  for (let i = 0; i < 6; i++) sample(i % 2 === 0 ? 1000 : 3000)
  assert.equal(samples.forRequest('A').adjustment, undefined)
})

test('The same opt-in estimate drives history, preview and the wire, and a route edit resets it', async (t) => {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  t.after(() => store.close())
  const endpoints = store.catalog.endpoints
  const base = endpointInput.parse({ name: 'Calibration', baseUrl: 'https://mock.invalid', auth: 'none' })
  const ep = await endpoints.saveEndpoint(base)
  const route = `${ep.id}/demo`
  const configured = await endpoints.setModelLimits(ep.id, {
    revision: ep.revision,
    model: 'demo',
    limits: { calibrate: true },
  })
  const preset = store.prompts.create({
    ...store.prompts.get('tavern').preset,
    completion: { stream: false },
    generation: { contextWindow: 9000, maxTokens: 1000 },
  })
  const chat = store.start(1, { actors: [], muted: [] }, { promptPreset: preset.id, model: route })
  const session = new ChatSession(store, chat)
  const reports: PromptReport[] = []
  session.onPrompt((r) => reports.push(r))
  t.mock.method(globalThis, 'fetch', async () => {
    const report = reports.at(-1)!
    const raw = report.calibration?.rawTokens ?? report.tokens
    return Response.json({
      choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
      usage: {
        prompt_tokens: Math.round(raw * 0.72),
        prompt_tokens_details: { cached_tokens: 2300 },
        completion_tokens: 1,
      },
    })
  })
  const text = 'a bright day. '.repeat(1050)
  await session.ask(route, text)
  for (let i = 1; i < 6; i++) await session.ask(route, 'more')
  assert.ok(reports.every((r) => !r.calibration))
  const op = { type: 'ask' as const, text: 'a bright day. '.repeat(1050) }
  const preview = session.preview(route, op)
  assert.equal(preview.calibration?.factor, 0.85)
  assert.ok(preview.calibration!.rawTokens > preview.budget.available)
  assert.ok(preview.tokens <= preview.budget.available)
  assert.equal(preview.coverage?.included, 12)
  await session.ask(route, op.text)
  assert.deepEqual(reports.at(-1)?.calibration, preview.calibration)
  assert.equal(reports.at(-1)?.tokens, preview.tokens)
  const remove = store.hooks.api.registerTokenCounter('compatible/demo', () => 1)
  assert.equal(session.preview(route, op).calibration, undefined)
  remove()
  await endpoints.saveEndpoint({ ...base, baseUrl: 'https://other.invalid' }, configured)
  assert.equal(session.preview(route, op).calibration, undefined)
})
