import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { type TestContext, test } from 'node:test'
import { maxTextBytes } from '../shared/text-files.ts'
import { ChatStore } from '../src/chats/store.ts'

async function fixture(t: TestContext, rows: unknown[]) {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  t.after(() => store.close())
  const chat = await store.files.create(1, {
    roster: { actors: [], muted: [] },
    options: {},
    history: rows.map((row) => JSON.stringify(row)).join('\n'),
  })
  return { store, chat }
}

test('Large attachments cannot crowd public messages out of the plugin window, even when excluded', async (t) => {
  const blob = 'private-body'.padEnd(maxTextBytes, 'x')
  const rows = Array.from({ length: 4 }, (_, n) => ({
    is_user: true,
    mes: `row ${n}`,
    extra: { n },
    nobot_files: [{ name: 'private.txt', text: blob }],
  }))
  const { store, chat } = await fixture(t, [{ is_user: true, mes: 'first' }, ...rows])
  const window = store.timeline.pluginHistory(chat, 20)
  assert.equal(window.start, 0)
  assert.equal(window.total, 5)
  assert.equal(window.messages.length, 5)
  assert.doesNotMatch(JSON.stringify(window), /private/)
  const tail = window.messages.slice(1)
  assert.deepEqual(
    tail.map((m) => m.extra),
    rows.map((row) => row.extra),
  )
  let next = chat
  for (const m of tail) next = store.editFile(next, m.id, { index: 0, action: 'exclude' })
  assert.deepEqual(store.timeline.pluginHistory(next, 20), window)
  for (const m of tail) next = store.editFile(next, m.id, { index: 0, action: 'remove' })
  assert.deepEqual(store.timeline.pluginHistory(next, 20), window)
})

test('Only returned extra fields consume the history budget; oversized swipe sets still fail explicitly', async (t) => {
  const value = 'x'.repeat(130000)
  const swipes = ['A', 'B', 'C', 'D', 'E']
  const rows = (big: boolean) => [
    { is_user: true, mes: 'question' },
    {
      is_user: false,
      mes: 'B',
      swipe_id: 1,
      swipes,
      swipe_info: swipes.map((text) => ({ reasoning: value, extra: { text, ...(big && { value }) } })),
    },
  ]
  const { store, chat } = await fixture(t, rows(false))
  const visible = store.timeline.pluginHistory(chat, 20, undefined, { swipes: true }).messages.at(-1)!
  assert.deepEqual(visible.swipes, swipes)
  assert.deepEqual(
    visible.swipeExtras,
    swipes.map((text) => ({ text })),
  )
  assert.equal(visible.swipe, 1)
  const large = await fixture(t, rows(true))
  assert.throws(() => large.store.timeline.pluginHistory(large.chat, 20, undefined, { swipes: true }), {
    code: 'PLUGIN_HISTORY_LIMIT',
  })
  const full = await fixture(
    t,
    swipes.map((mes) => ({ is_user: true, mes, extra: { value } })),
  )
  const page = full.store.timeline.pluginHistory(full.chat, 20)
  assert.equal(page.start, 2)
  assert.deepEqual(
    page.messages.map((m) => m.text),
    swipes.slice(2),
  )
})
