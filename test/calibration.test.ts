import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { type TestContext, test } from 'node:test'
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

async function warmed(t: TestContext, name: string) {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  t.after(() => store.close())
  const endpoints = store.catalog.endpoints
  const base = endpointInput.parse({ name, baseUrl: 'https://mock.invalid', auth: 'none' })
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
  const op = { type: 'ask' as const, text }
  return { store, session, route, op, reports, endpoints, base, configured }
}

test('The same opt-in estimate drives history, preview and the wire, and a route edit resets it', async (t) => {
  const { store, session, route, op, reports, endpoints, base, configured } = await warmed(t, 'Calibration')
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

test('Segmented input revokes calibration before allocation, including during automatic history reads', async (t) => {
  const { session, route, op, reports } = await warmed(t, 'Segmented')
  const segmented = { ...op, text: op.text + 'x'.repeat(1024) }
  const preview = session.preview(route, segmented)
  assert.equal(preview.tokenSource, 'mixed')
  assert.equal(preview.calibration, undefined)
  assert.equal(preview.calibrationSkipped, 'mixed')
  assert.ok(preview.coverage!.included < 12)
  assert.ok(preview.tokens <= preview.budget.available)
  assert.equal(session.preview(route, op).calibration?.samples, 6)
  await session.ask(route, segmented.text)
  const report = reports.at(-1)!
  assert.equal(report.tokens, preview.tokens)
  assert.equal(report.calibrationSkipped, 'mixed')
  assert.equal(report.calibration, undefined)
  const next = session.preview(route, { type: 'ask', text: 'Next' })
  assert.equal(next.calibration, undefined)
  assert.equal(next.tokenSource, 'mixed')
  assert.equal(next.calibrationSkipped, 'mixed')
  assert.ok(next.tokens <= next.budget.available)
})

test('Segmentation introduced by a prompt filter reflows the same edits without replaying the filter', async (t) => {
  const { store, session, route, op } = await warmed(t, 'Projected')
  const stages: string[] = []
  const projected = new ChatSession(store, session.currentChat, null, 'visible', {
    isMobile: false,
    promptFilter: async (stage) => {
      stages.push(stage.stage)
      if (stage.stage === 'context') return { stage: 'context' }
      const index = stage.messages.findLastIndex((m) => m.role === 'user')
      return { stage: 'prompt', edits: [{ index, text: op.text + 'x'.repeat(1024) }] }
    },
  })
  const report = await projected.previewAsync(route, op)
  assert.equal(stages.filter((s) => s === 'prompt').length, 1)
  assert.equal(report.tokenSource, 'mixed')
  assert.equal(report.calibration, undefined)
  assert.equal(report.calibrationSkipped, 'mixed')
  assert.ok(report.tokens <= report.budget.available)
  assert.ok(report.coverage!.included < 12)
  assert.ok(report.messages.some((m) => m.content.endsWith('x'.repeat(1024))))
})
