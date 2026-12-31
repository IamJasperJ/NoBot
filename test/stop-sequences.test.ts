import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { exportCompletion } from '../shared/prompt-exchange.ts'
import { maxStopSequences } from '../shared/stops.ts'
import { ChatStore } from '../src/chats/store.ts'
import { generationCapabilities, planGeneration } from '../src/prompt/generation.ts'
import { importPreset } from '../src/prompt/import.ts'
import { resolveModel } from '../src/providers/models.ts'
import { selectStops } from '../src/providers/stops.ts'
import { ChatSession } from '../src/runtime/session.ts'
import { defaultPreferences } from '../src/storage/preferences.ts'

const markers = ['one', 'two', 'three', 'four', 'five', 'six']
const model = 'compatible/google/gemini-helium'
const ask = { type: 'ask' as const, text: 'Hello' }

test('Preset storage, import and export preserve the logical list before transport selection', () => {
  const full = Array.from({ length: maxStopSequences }, (_, i) => `marker-${i}`)
  full[0] = '\n'
  full[1] = ' '
  const data = ['', ...full, null, '']
  for (const source of [{ stop: data }, { custom_stopping_strings: JSON.stringify(data) }]) {
    const { preset } = importPreset({ main_prompt: 'Main', ...source })
    assert.deepEqual(preset.generation?.stop, full)
    assert.partialDeepStrictEqual(exportCompletion(preset), { stop: full })
  }
  assert.throws(() => importPreset({ stop: [...data, 'extra'] }), { code: 'STOP_SEQUENCE_LIMIT' })
  assert.throws(() => importPreset({ stop: ['x'.repeat(513)] }))
  assert.throws(() => importPreset({ stop: [123] }))
})

test('Transport selection is based on the API and explicit model policy, never a gateway model alias', () => {
  assert.deepEqual(selectStops('openai-completions', markers), markers.slice(0, 4))
  assert.deepEqual(selectStops('openai-responses', markers), [])
  assert.deepEqual(selectStops('openai-codex-responses', markers), [])
  assert.deepEqual(selectStops('anthropic-messages', markers), markers)
  assert.deepEqual(selectStops('google-generative-ai', ['x'.repeat(17), ...markers]), markers.slice(0, 4))
  const custom = resolveModel(model)
  const plan = planGeneration(custom, defaultPreferences, { stop: markers })
  assert.deepEqual(plan.options.samplingParams?.stop, markers.slice(0, 4))
  assert.deepEqual(plan.stops.local, markers)
  assert.deepEqual(plan.stops.usage, { local: 6, sent: 4 })
  const denied = resolveModel('compatible/o3-mini')
  assert.equal(generationCapabilities(denied).supported.includes('stop'), false)
  assert.deepEqual(planGeneration(denied, defaultPreferences, { stop: markers }).stops.usage, { local: 6, sent: 0 })
  const configured = { ...custom, requestFields: { omit: ['stop'] } }
  assert.equal(generationCapabilities(configured).supported.includes('stop'), false)
  assert.deepEqual(planGeneration(configured, defaultPreferences, { stop: markers }).stops.usage, { local: 6, sent: 0 })
})

test('A stop omitted on the wire still truncates locally, including after a script replaces the list', async (t) => {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  t.after(() => store.close())
  await store.catalog.saveKey('compatible', { apiKey: 'synthetic', baseUrl: 'http://127.0.0.1:1/v1' })
  const { preset } = importPreset({ main_prompt: 'Main', stop: [...markers, '<{{char}}>'] })
  const actor = store.characters.create({ name: 'Guide' })
  const prompt = store.prompts.create(preset)
  const chat = store.start(1, { actors: [actor.id], muted: [] }, { promptPreset: prompt.id })
  const sent: unknown[] = []
  const script = ['a1', 'a2', 'a3', 'a4', '<Script>']
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)).stop)
    const content = sent.length === 1 ? 'Text<Guide>hidden' : 'Text<Script>hidden'
    const event = { choices: [{ index: 0, delta: { content }, finish_reason: 'stop' }] }
    return new Response(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`, {
      headers: { 'content-type': 'text/event-stream' },
    })
  })
  const normal = new ChatSession(store, chat)
  const preview = normal.preview(model, ask)
  assert.deepEqual(preview.stopUsage, { local: 7, sent: 4 })
  assert.deepEqual(preview.requestParams?.stop, markers.slice(0, 4))
  assert.deepEqual(normal.preview('compatible/o3-mini', ask).stopUsage, { local: 7, sent: 0 })
  assert.deepEqual(normal.preview('compatible/o3-mini', ask).requestParams?.stop, undefined)
  await normal.ask(model, ask.text)
  assert.equal(store.timeline.page(normal.currentChat!).at(-1)?.displayContent, 'Text')
  const scripted = new ChatSession(store, normal.currentChat!, null, 'visible', {
    isMobile: false,
    promptFilter: async (stage) =>
      stage.stage === 'context' ? { stage: 'context' } : { stage: 'prompt', edits: [], controls: { stop: script } },
  })
  const view = await scripted.previewAsync(model, ask)
  assert.deepEqual(view.stopUsage, { local: 5, sent: 4 })
  assert.deepEqual(view.requestParams?.stop, script.slice(0, 4))
  await scripted.ask(model, ask.text)
  assert.deepEqual(sent, [markers.slice(0, 4), script.slice(0, 4)])
  assert.equal(store.timeline.page(scripted.currentChat!).at(-1)?.displayContent, 'Text')
  assert.deepEqual(store.prompts.get(prompt.id).preset.generation?.stop, [...markers, '<{{char}}>'])
})
