import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { type TestContext, test } from 'node:test'
import { ChatStore } from '../src/chats/store.ts'
import { importPreset } from '../src/prompt/import.ts'
import { ChatSession } from '../src/runtime/session.ts'

const model = 'compatible/long-history'
const ask = { type: 'ask' as const, text: 'Continue' }
function setup(t: TestContext) {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  t.after(() => store.close())
  const { preset } = importPreset({
    openai_max_context: 512,
    openai_max_tokens: 128,
    prompts: [
      { identifier: 'init', name: 'Init', content: '{{setvar::place::river}}' },
      { identifier: 'custom', name: 'Setting', content: `Location={{getvar::place}}. ${'lore '.repeat(44)}` },
      { identifier: 'end', name: 'Ending', content: 'Last instruction.' },
      { identifier: 'skip', content: 'Do not send.' },
    ],
    prompt_order: [
      {
        order: [
          { identifier: 'init' },
          { identifier: 'custom' },
          { identifier: 'skip', enabled: false },
          { identifier: 'chatHistory' },
          { identifier: 'end' },
        ],
      },
    ],
  })
  const profile = store.prompts.create({ ...preset, temporaryVariables: false })
  const messages = Array.from({ length: 80 }, (_, i) => ({
    role: i % 2 ? ('assistant' as const) : ('user' as const),
    text: `Step ${i} ${'word '.repeat(20)}`,
    timestamp: i,
  }))
  const chat = store.start(1, { actors: [], muted: [] }, { promptPreset: profile.id }, null, messages)
  return { chat, profile, store }
}

test('Ordered preset prompts survive history saturation on both sides of history and local macros do not persist', async (t) => {
  const { store, chat } = setup(t)
  const session = new ChatSession(store, chat, null, 'visible')
  const view = await session.previewAsync(model, ask)
  assert.equal(view.messages[0]?.content.startsWith('Location=river.'), true)
  assert.equal(view.messages.at(-1)?.content, 'Last instruction.')
  assert.equal(view.messages.at(-2)?.content, ask.text)
  assert.doesNotMatch(JSON.stringify(view.messages), /Do not send|\{\{setvar/)
  assert.deepEqual(store.variables.read(chat).entries, [])
  assert.ok(!view.excluded.some((e) => e.reason === 'budget'))
  assert.equal(view.placements.find((x) => x.id === 'custom')?.label, 'Setting')
  const c = view.coverage!
  assert.equal(c.total, 80)
  assert.ok(c.unloaded > 0 && c.trimmed > 0)
  assert.equal(c.included + c.trimmed + c.unloaded + c.filtered, 80)
  assert.equal(c.last, chat.leaf)
  assert.equal(c.first, c.last! - c.included + 1)
  assert.equal(view.includedMessages, c.included + 1)
  assert.ok(view.tokens <= view.budget.available)
})

test('History diagnostics respect message limits, excluded messages, hooks, retry parents and continued prefills', async (t) => {
  const { store, chat, profile } = setup(t)
  const current = store.play.visibility(chat, chat.leaf! - 1, true)
  const session = new ChatSession(store, current, 5, 'visible')
  const filtered = store.hooks.use('history', ({ messages }) => messages.map((_, i) => i).slice(1))
  const view = session.preview(model, ask)
  assert.deepEqual(view.coverage, {
    total: 79,
    included: 4,
    first: chat.leaf! - 4,
    last: chat.leaf,
    unloaded: 74,
    limit: 5,
    filtered: 1,
    trimmed: 0,
  })
  filtered()
  const continued = await session.previewAsync(model, { type: 'continue' }, undefined, {
    ...profile.preset,
    completion: { continuePrefill: true },
  })
  assert.equal(continued.coverage?.last, chat.leaf)
  assert.equal(continued.coverage?.included, 5)
  const retried = new ChatSession(store, chat, 5, 'visible')
  assert.throws(() => retried.preview(model, ask), { code: 'CHAT_REOPEN_REQUIRED' })
  const swipe = await session.previewAsync(model, { type: 'retry', id: chat.leaf! - 2 })
  assert.equal(swipe.coverage?.last, chat.leaf! - 3)
  assert.equal(swipe.coverage.total, 77)
})

test('Insufficient room for the preset fails clearly before inference and an omitted hook block stays omitted', (t) => {
  const { store, chat, profile } = setup(t)
  const session = new ChatSession(store, chat, null, 'visible')
  const preset = profile.preset
  preset.prompts.find((p) => p.identifier === 'custom')!.content = 'overflow '.repeat(2000)
  store.prompts.update(profile.id, profile.revision, preset)
  assert.throws(() => session.preview(model, ask), { code: 'CONTEXT_BUDGET_EXCEEDED', message: /Setting/ })
  store.hooks.use('blocks', ({ blocks }) => [{ index: blocks.findIndex((b) => b.id === 'custom'), omit: true }])
  assert.ok(session.preview(model, ask).excluded.some((e) => e.reason === 'hook' && e.label === 'Setting'))
})
