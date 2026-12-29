import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { browserContext, type PromptInjection, promptInjections } from '../shared/generation.ts'
import { ChatStore } from '../src/chats/store.ts'
import { injectionApi as create } from '../src/plugins/sdk/injections.js'
import { ChatSession } from '../src/runtime/session.ts'
import { createWorkspace } from '../src/server/workspace.ts'

const base: PromptInjection = {
  id: 'note',
  content: 'Writer instruction',
  position: 'in_chat',
  depth: 1,
  role: 'system',
  should_scan: false,
}

test('Temporary prompts consume only accepted snapshots and protect newer replacements', async () => {
  type Batch = { receipt: number; prompts: PromptInjection[] }
  type Filter = (input: object, meta: { revision: number }) => Promise<Batch>
  let filter: Filter | undefined
  let accept: (receipt: { receipt: number }) => void
  const sdk = create(
    { can: () => true, synchronize: async () => {} },
    {
      inject(fn: Filter) {
        filter = fn
        return () => {
          filter = undefined
        }
      },
      on(_name: string, fn: typeof accept) {
        accept = fn
      },
    },
  )
  const read = () => filter!({}, { revision: 1 })
  const initial = sdk.injectPrompts([base], { once: true })
  const preview = await read()
  assert.deepEqual(preview.prompts, [base])
  assert.deepEqual(await read(), preview)
  sdk.injectPrompts([{ ...base, content: 'updated' }], { once: true })
  initial.uninject()
  accept!(preview)
  sdk.injectPrompts([{ ...base, id: 'disabled', filter: async () => false }])
  const next = await read()
  assert.deepEqual(next.prompts, [{ ...base, content: 'updated' }])
  accept!(next)
  assert.deepEqual((await read()).prompts, [])
  sdk.uninjectPrompts(['disabled'])
  assert.equal(filter, undefined)
  assert.throws(() => sdk.injectPrompts([base, { ...base, depth: -1 }]))
  assert.equal(filter, undefined)
  assert.throws(() => create({ can: () => false }, { on() {} }).injectPrompts([base]), /Permission denied/)
})

test('Prompt grants inject by depth, scan independently and cannot rewrite stored history', async (t) => {
  const service = createWorkspace(new ChatStore(new DatabaseSync(':memory:')))
  t.after(() => service.close())
  const { store, panels, plugins } = service
  const chat = store.start(1, { actors: [], muted: [] }, {}, null, [
    { role: 'assistant', text: 'Earlier', timestamp: 1 },
  ])
  store.lore.add(
    1,
    [
      { keys: ['signal'], content: 'Lore activated' },
      { keys: ['Writer'], content: 'Unexpected lore' },
    ],
    chat,
  )
  const id = 'injection-test'
  await plugins.register({ id, name: id, version: '1', apiVersion: 1 }, async () => ({
    activate({ panel }) {
      panel({
        title: 'Writer',
        html: '<main></main>',
        permissions: ['prompt.inject', 'messages.read'],
        filters: ['injections'],
      })
    },
  }))
  await plugins.update(id, { enabled: true, revision: 0, values: {} })
  const token = panels.open(chat, id, 1, ['prompt.inject']).token
  const readOnly = panels.open(chat, id, 1, ['messages.read']).token
  const prompts = [base, { ...base, id: 'signal', position: 'none' as const, content: 'signal', should_scan: true }]
  const ask = { type: 'ask' as const, text: 'Question' }
  const context = (token: string) =>
    panels.context(chat, ask, browserContext.parse({ isMobile: false, injections: [{ token, prompts }] }))
  assert.throws(() => context(readOnly), { code: 'PLUGIN_ACCESS_DENIED' })
  assert.throws(() => promptInjections.parse([base, base]))
  const prepared = context(token)
  assert.ok(!JSON.stringify(prepared).includes(token))
  const result = await new ChatSession(store, chat, null, 'visible', prepared).previewAsync('compatible/test', ask)
  const rows = result.messages.map((m) => m.content)
  assert.match(rows.join(' '), /Lore activated/)
  assert.doesNotMatch(rows.join(' '), /signal|Unexpected lore/)
  const at = rows.findIndex((value) => typeof value === 'string' && value.includes(base.content))
  assert.ok(at >= 0 && at < rows.indexOf(ask.text))
  assert.equal(result.messages[at]!.role, 'system')
  assert.deepEqual(
    store.timeline.page(chat).map((m) => m.content),
    ['Earlier'],
  )
  panels.revoke(token, chat.worldId, chat.id, id)
  assert.throws(() => context(token), { code: 'PLUGIN_ACCESS_DENIED' })
})
