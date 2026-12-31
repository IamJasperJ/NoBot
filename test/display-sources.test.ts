import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { type TestContext, test } from 'node:test'
import { chatPageSize } from '../shared/generation.ts'
import { type DisplaySource, pluginPanel } from '../shared/plugins.ts'
import { ChatStore } from '../src/chats/store.ts'
import { exportHistory, readHistory } from '../src/play/exchange.ts'
import { pluginData } from '../src/plugins/data.ts'
import { createWorkspace } from '../src/server/workspace.ts'

const descriptor: DisplaySource = {
  role: 'user',
  field: 'translation',
  matches: 'internal',
  text: 'publicText',
  version: 1,
  indexes: ['row'],
  optionalIndexes: ['update'],
}
const panel = {
  title: 'Renderer',
  html: '<main></main>',
  start: 'preset' as const,
  filters: ['display'] as const,
  permissions: ['messages.read', 'preset.read'] as const,
  displaySources: [descriptor],
}
async function setup(t: TestContext, direct = true) {
  const service = createWorkspace(new ChatStore(new DatabaseSync(':memory:')))
  t.after(() => service.close())
  const { store, plugins } = service
  const id = 'renderer'
  await plugins.register(
    { apiVersion: 1, id, name: id, version: '1' },
    async () => ({
      activate(ctx) {
        ctx.panel({ ...panel, filters: [...panel.filters], permissions: [...panel.permissions] })
      },
    }),
    direct,
  )
  const enable = (revision: number, enabled = true) => plugins.update(id, { enabled, revision, values: {} })
  const imported = (rows: unknown[]) =>
    store.start(
      1,
      { actors: [], muted: [] },
      {},
      undefined,
      readHistory(rows.map((row) => JSON.stringify(row)).join('\n')),
    )
  return { store, enable, imported, app: service.app }
}
const line = (text: string, values: object = {}) => ({
  name: 'A',
  is_user: true,
  mes: 'Original',
  extra: { translation: { version: 1, internal: 'Original', publicText: text, row: 0, ...values } },
})

test('Display records project per row across every page without affecting raw, SDK or model text', async (t) => {
  const { store, enable, imported, app } = await setup(t)
  const count = chatPageSize * 2 + 9
  const chat = imported(Array.from({ length: count }, (_, n) => line(`Message ${n}`)))
  const first = store.timeline.page(chat)
  assert.equal(first[0]?.displayContent, undefined)
  await enable(0)
  const rows = store.timeline.page(chat)
  assert.ok(rows[0]?.displayRevision)
  assert.equal(rows.at(-1)?.displayContent, `Message ${count - 1}`)
  const path = `http://localhost/api/worlds/1/chats/${chat.id}`
  const page = await app.request(`${path}/messages?before=${rows[0]!.id}`)
  assert.equal(page.status, 200)
  const previous = (await page.json()) as typeof rows
  assert.equal(previous[0]!.displayContent, 'Message 9')
  const initial = store.timeline.page(chat, previous[0]!.id)
  assert.deepEqual(
    initial.map((row) => row.displayContent),
    Array.from({ length: 9 }, (_, n) => `Message ${n}`),
  )
  assert.ok(
    [...initial, ...previous, ...rows].every(
      (row) => row.content === 'Original' && row.displayRevision === rows[0]!.displayRevision,
    ),
  )
  assert.equal(JSON.stringify(store.transcript(chat)).includes('Message '), false)
  const sdk = pluginData(store, chat, 'renderer', new AbortController().signal, 'messages.read', { limit: 2 }) as {
    messages: { text: string }[]
  }
  assert.deepEqual(
    sdk.messages.map((m) => m.text),
    ['Original', 'Original'],
  )
  const history = await new Response(exportHistory(store, chat, 'jsonl')).text()
  assert.doesNotMatch(history, /Message /)
  await enable(1)
  assert.equal(store.timeline.page(chat).at(-1)?.displayContent, rows.at(-1)?.displayContent)
  await enable(2, false)
  assert.deepEqual(store.timeline.page(chat), first)
})

test('Replacement guards reject stale, malformed, hidden or wrong-role fields and keep edits authoritative', async (t) => {
  const { store, imported, enable } = await setup(t)
  await enable(0)
  const chat = imported([
    line('One'),
    line('Two', { update: 0 }),
    line('bad', { internal: 'original' }),
    line('bad', { version: 2 }),
    line('bad', { row: -1 }),
    line('bad', { row: 0.5 }),
    line('bad', { update: null }),
    line('bad', { update: -1 }),
    line('   '),
    line('bad', { publicText: {} }),
    { ...line('bad'), is_user: false },
    { ...line('bad'), is_system: true },
    { is_user: true, mes: 'Author', extra: { display_text: '**Visible**' } },
  ])
  const rows = store.timeline.page(chat)
  assert.deepEqual(
    rows.slice(0, 2).map((r) => r.displayContent),
    ['One', 'Two'],
  )
  assert.ok(rows.slice(2, -1).every((row) => row.displayContent === undefined))
  assert.equal(rows.at(-1)?.displayContent, '**Visible**')
  const first = store.edit(chat, rows[0]!.id, 'Edited').cursor
  const next = store.edit(first, rows.at(-1)!.id, 'Edited again').cursor
  const changed = store.timeline.page(next)
  assert.equal(changed[0]?.displayContent, undefined)
  assert.equal(changed.at(-1)?.displayContent, undefined)
})

test('Only trusted panels with display permissions may register bounded public metadata paths', async (t) => {
  const { enable, store, imported } = await setup(t, false)
  await assert.rejects(enable(0), { code: 'PLUGIN_CAPABILITY_DENIED' })
  assert.equal(pluginPanel.safeParse({ ...panel, filters: [] }).success, false)
  assert.equal(
    pluginPanel.safeParse({ ...panel, displaySources: [{ ...descriptor, field: 'unsafe.field' }] }).success,
    false,
  )
  const chat = imported([
    line('bad'),
    { name: 'Helper', is_user: false, mes: 'Source', extra: { display_text: 'Translation' } },
  ])
  const rows = store.timeline.page(chat)
  assert.equal(rows[0]?.displayContent, undefined)
  assert.equal(rows[1]?.displayContent, 'Translation')
  assert.equal(rows[1]?.content, 'Source')
  assert.equal(rows[1]?.metadataDisplay, true)
})
