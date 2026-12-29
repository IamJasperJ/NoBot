import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { exportBlocks, exportCompletion } from '../shared/prompt-exchange.ts'
import { ChatStore } from '../src/chats/store.ts'
import { importPreset } from '../src/prompt/import.ts'
import { completionOptions } from '../src/providers/completions.ts'
import { resolveModel } from '../src/providers/models.ts'
import { ChatSession } from '../src/runtime/session.ts'

const raw = {
  name: 'Editor',
  stream_openai: false,
  n: 3,
  temperature: 0.7,
  top_p: 0.6,
  reasoning_effort: 'high',
  show_thoughts: true,
  assistant_prefill: 'Hello {{user}}',
  continue_prefill: true,
  continue_postfix: '\n',
  bias_preset_selected: 'Local',
  bias_presets: { Local: [{ text: 'talk', value: -2 }] },
  logit_bias: { 27: 15 },
  custom_url: 'https://private.example',
  custom_include_headers: 'secret-private-value',
  unknown_option: 'omitted',
  prompts: [
    { identifier: 'main', content: 'Main' },
    ...['swipe', 'regenerate', 'quiet', 'impersonate'].map((name) => ({
      identifier: name,
      content: `only-${name}`,
      injection_trigger: [name],
    })),
  ],
}
test('Completion import and export distinguish credentials, missing references, wire options and merge-only operations', () => {
  const imported = importPreset(raw)
  assert.deepEqual(imported.blocked, ['custom_url', 'custom_include_headers'])
  assert.equal(imported.preset.completion?.n, 3)
  assert.deepEqual(imported.unsupported, ['unknown_option'])
  const exported = exportCompletion(imported.preset)
  assert.doesNotMatch(JSON.stringify(exported), /private.example|secret-private/)
  const again = importPreset(JSON.parse(JSON.stringify(exported)))
  assert.deepEqual(again.preset.completion, imported.preset.completion)
  assert.deepEqual(again.preset.generation, imported.preset.generation)
  const without = importPreset(raw, 'Only prompts', undefined, false)
  assert.equal(without.preset.generation, undefined)
  assert.equal(without.preset.completion, undefined)
  assert(!without.applied.includes('temperature') && without.unsupported.includes('n'))
  const bad = importPreset({ main_prompt: 'Hello', bias_preset_selected: 'not installed' })
  assert(bad.unsupported.includes('bias_preset_selected'))
  const bundle = { type: 'full', version: 1, data: exportBlocks(imported.preset, 'swipe') }
  const copied = importPreset(bundle)
  assert(copied.preset.order.some((s) => s.identifier === 'chatHistory'))
  assert(copied.preset.order.some((s) => s.identifier === 'swipe'))
  const draft = importPreset({ main_prompt: 'Original', n: 1 }).preset
  const merged = importPreset(bundle, undefined, undefined, true, { preset: draft, useOrder: false, replace: false })
  assert.equal(merged.preset.completion?.n, 1)
  assert.equal(merged.preset.prompts.find((d) => d.identifier === 'main')?.content, 'Original')
  assert.equal(merged.preset.prompts.find((d) => d.identifier === 'swipe')?.content, 'only-swipe')
})

test('Prefills, named triggers, biases and per-block costs follow the selected request type', (t) => {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  t.after(() => store.close())
  const actor = store.characters.create({ name: 'Guide' })
  const player = store.characters.create({ name: 'Lin' })
  const preset = store.prompts.create(importPreset(raw).preset)
  const chat = store.start(1, { actors: [actor.id], muted: [], player: player.id }, { promptPreset: preset.id }, null, [
    { role: 'user', text: 'Question', name: 'Lin', timestamp: 1 },
    { role: 'assistant', text: 'Response', name: 'Guide', timestamp: 2 },
  ])
  const session = new ChatSession(store, chat)
  const model = 'compatible/test'
  const next = session.preview(model, { type: 'ask', text: 'next' })
  assert.equal(next.messages.at(-1)?.content, 'next')
  assert.equal(preset.preset.completion?.prefillScope, 'anthropic')
  assert.equal(
    session.preview('anthropic/claude-opus-4-5', { type: 'ask', text: 'next' }).messages.at(-1)?.content,
    'Hello Lin',
  )
  assert(next.blockTokens.chatHistory! > 0)
  assert.equal(next.requestParams!.stream, false)
  assert.equal(next.requestParams!.n, 3)
  assert.equal(next.requestParams!.reasoning_effort, 'high')
  assert(Object.keys(next.requestParams!.logit_bias as object).length > 1)
  for (const mode of ['swipe', 'regenerate'] as const) {
    const preview = session.preview(model, { type: 'retry', id: chat.leaf!, mode })
    assert.equal(preview.trigger, mode)
    assert.deepEqual(
      preview.messages.filter((m) => m.content.startsWith('only-')).map((m) => m.content),
      [`only-${mode}`],
    )
  }
  assert(session.preview(model, { type: 'summarize' }).messages.some((m) => m.content === 'only-quiet'))
  assert(session.preview(model, { type: 'impersonate' }).messages.some((m) => m.content === 'only-impersonate'))
  const continued = session.preview(model, { type: 'continue' })
  assert.equal(continued.messages.at(-1)?.content, 'Response')
  assert.equal(continued.requestParams!.n, undefined)
})

test('Non-streaming responses reject invalid or unexpected alternatives before publishing any choice', async (t) => {
  const model = resolveModel('compatible/test')
  const choice = (index: number, reason = 'stop') => ({
    index,
    message: { role: 'assistant', content: 'answer' },
    finish_reason: reason,
  })
  for (const choices of [
    [choice(0), choice(0)],
    [choice(0), choice(1), choice(2)],
    [choice(0), choice(1, 'content_filter')],
  ]) {
    const mock = t.mock.method(globalThis, 'fetch', async () => Response.json({ choices }))
    const alternatives: { text: string; truncated: boolean }[] = []
    const adapter = completionOptions(model, { alternatives }, { n: 2 })
    await assert.rejects(adapter.fetch('http://localhost/', { body: '{}' }), { code: 'INVALID_COMPLETION' })
    assert.deepEqual(alternatives, [])
    mock.mock.restore()
  }
})
