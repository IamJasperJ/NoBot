import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { ChatStore } from '../src/chats/store.ts'
import { generationSchema, planGeneration } from '../src/prompt/generation.ts'
import { importPreset } from '../src/prompt/import.ts'
import { resolveModel } from '../src/providers/models.ts'
import { ChatSession } from '../src/runtime/session.ts'
import { createWorkspace } from '../src/server/workspace.ts'
import { defaultPreferences } from '../src/storage/preferences.ts'

const source = {
  prompts: [],
  openai_max_context: 8192,
  openai_max_tokens: 450,
  temperature: 0,
  top_p: 0.9,
  top_k: 40,
  top_a: 0,
  min_p: 0.04,
  repetition_penalty: 1.1,
  frequency_penalty: 0.2,
  presence_penalty: -0.4,
  seed: 0,
  stop: ['<end>'],
  openai_model: 'not-the-selected-model',
  custom_url: 'https://example.invalid',
  proxy_password: 'sensitive',
  custom_include_headers: 'Authorization: sensitive',
  custom_include_body: '{"tools":[{}]}',
  samplingParams: { messages: [], tools: [], sensitive: true },
}

test('Sampling is imported by default without replacing the endpoint, model, credentials, or messages', () => {
  assert.equal(importPreset(source, 'A', undefined, false).preset.generation, undefined)
  const { preset } = importPreset(source, 'A')
  assert.doesNotMatch(JSON.stringify(preset), /example.invalid|sensitive|not-the-selected-model/)
  const plan = planGeneration(
    resolveModel('compatible/demo'),
    { ...defaultPreferences, temperature: 1, maxTokens: 128 },
    preset.generation,
    undefined,
    'extended',
  )
  assert.equal(plan.budget.window, 8192)
  assert.equal(plan.budget.output, 450)
  assert.deepEqual(plan.options, {
    temperature: 0,
    maxTokens: 450,
    samplingParams: {
      top_p: 0.9,
      top_k: 40,
      top_a: 0,
      min_p: 0.04,
      repetition_penalty: 1.1,
      frequency_penalty: 0.2,
      presence_penalty: -0.4,
      seed: 0,
      stop: ['<end>'],
    },
  })
  assert.throws(() => generationSchema.parse({ messages: [] }))
  assert.throws(() => generationSchema.parse({ contextWindow: 1024, maxTokens: 2048 }))
  assert.throws(() => importPreset({ ...source, top_p: 1.5 }, 'B'))
})

test('Explicit neutral samplers survive import while absent fields and random seed stay unset', () => {
  const common = { main_prompt: 'A short greeting', seed: -1 }
  assert.equal(importPreset(common).preset.generation, undefined)
  const { preset } = importPreset({ ...common, top_a: 0, top_k: 0, min_p: 0, repetition_penalty: 1 })
  assert.deepEqual(preset.generation, { topA: 0, topK: 0, minP: 0, repetitionPenalty: 1 })
})

test('Provider-specific controls stay out of incompatible payloads and are reported by the preview', () => {
  const model = resolveModel('compatible/demo')
  const custom = importPreset(source, 'B', undefined, true).preset.generation
  const standard = planGeneration(model, defaultPreferences, custom)
  assert.deepEqual(standard.options.samplingParams, {
    top_p: 0.9,
    frequency_penalty: 0.2,
    presence_penalty: -0.4,
    seed: 0,
    stop: ['<end>'],
  })
  assert.deepEqual(standard.unsupported, ['topK', 'topA', 'minP', 'repetitionPenalty'])
  const other = planGeneration(
    { ...model, api: 'anthropic-messages', provider: 'anthropic' },
    defaultPreferences,
    custom,
    undefined,
    'extended',
  )
  assert.deepEqual(other.options, { temperature: 0, maxTokens: 450 })
  assert.ok(other.unsupported.includes('seed'))
  assert.ok(!other.unsupported.includes('stop'))
  assert.deepEqual(other.stops.native({}), { stop_sequences: ['<end>'] })
  const constrained = planGeneration(
    { ...model, windowSource: 'model', outputSource: 'model', maxTokens: 256, contextWindow: 2048 },
    defaultPreferences,
    custom,
  )
  assert.equal(constrained.budget.output, 256)
  assert.equal(constrained.options.maxTokens, 256)
  assert.equal(constrained.budget.window, 2048)
  assert.deepEqual(planGeneration(model, defaultPreferences).options, {})
  assert.throws(() => planGeneration(model, { ...defaultPreferences, maxTokens: 2048 }, { contextWindow: 1024 }), {
    code: 'INVALID_GENERATION_BUDGET',
  })
  const limits = planGeneration(model, defaultPreferences, { contextWindow: 4096 })
  assert.equal(limits.options.maxTokens, limits.budget.output)
})

test('An imported generation preset affects only the selected chat and its effective context budget', async (t) => {
  const db = new DatabaseSync(':memory:')
  const store = new ChatStore(db)
  const service = createWorkspace(store)
  t.after(() => service.close())
  const response = await service.app.request('http://localhost/api/prompt-presets/import', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-nobot': '1' },
    body: JSON.stringify({ source }),
  })
  assert.equal(response.status, 201)
  const { id } = (await response.json()) as { id: string }
  assert.doesNotMatch(
    String(db.prepare('SELECT definition FROM prompt_presets WHERE id=?').get(id)?.definition),
    /sensitive|example.invalid/,
  )
  const roster = { actors: [], muted: [] }
  const one = store.start(1, roster, { promptPreset: id })
  const two = store.start(1, roster)
  const ask = { type: 'ask' as const, text: 'test' }
  const preview = new ChatSession(store, one).preview('compatible/demo', ask)
  assert.equal(preview.budget.window, 8192)
  assert.equal(preview.budget.output, 450)
  assert.deepEqual(preview.unsupportedGeneration, ['topK', 'topA', 'minP', 'repetitionPenalty'])
  assert.equal(new ChatSession(store, two).preview('compatible/demo', ask).budget.window, 65536)
  assert.deepEqual(store.preferences.read(), defaultPreferences)
})

test('The same preset follows each world’s compatible sampling mode unless explicitly pinned', async (t) => {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  const service = createWorkspace(store)
  t.after(() => service.close())
  const world = store.worlds.create('Harbor')
  const imported = importPreset({ main_prompt: 'Welcome', top_k: 0, top_a: 0.7, min_p: 1, repetition_penalty: 1 })
  const base = store.prompts.create(imported.preset)
  const extended = store.prompts.create({ ...imported.preset, samplingMode: 'extended' })
  const standard = store.prompts.create({ ...imported.preset, samplingMode: 'standard' })
  function preview(worldId: number, promptPreset: string) {
    const chat = store.start(worldId, { actors: [], muted: [] }, { promptPreset })
    return new ChatSession(store, chat).preview('compatible/test', { type: 'ask', text: 'Hello' })
  }
  const skipped = ['topK', 'topA', 'minP', 'repetitionPenalty']
  assert.deepEqual(preview(1, base.id).unsupportedGeneration, skipped)
  assert.deepEqual(preview(world.id, base.id).unsupportedGeneration, [])
  assert.deepEqual(preview(1, extended.id).unsupportedGeneration, [])
  assert.deepEqual(preview(world.id, standard.id).unsupportedGeneration, skipped)
  assert.deepEqual(store.prompts.get(base.id).preset.generation, imported.preset.generation)
})
