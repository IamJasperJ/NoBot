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
  let accept: (receipt: { receipt: number; ids: string[] }) => void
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
  const accepted = ({ receipt, prompts }: Batch) => accept({ receipt, ids: prompts.map((p) => p.id) })
  accepted(preview)
  sdk.injectPrompts([{ ...base, id: 'disabled', filter: async () => false }], { once: true })
  const next = await read()
  assert.deepEqual(next.prompts, [{ ...base, content: 'updated' }])
  accepted(next)
  assert.deepEqual((await read()).prompts, [])
  assert.deepEqual(
    sdk.listPromptInjections().map((p) => p.id),
    ['disabled'],
  )
  sdk.uninjectPrompts(['disabled'])
  assert.equal(filter, undefined)
  assert.throws(() => sdk.injectPrompts([base, { ...base, depth: -1 }]))
  assert.equal(filter, undefined)
  const denied = create({ can: () => false }, { on() {} })
  assert.throws(() => denied.injectPrompts([base]), /Permission denied/)
  assert.throws(() => denied.listPromptInjections(), /Permission denied/)
  assert.throws(() => denied.uninjectPrompts(['note']), /Permission denied/)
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
  const prompts: PromptInjection[] = [
    base,
    { ...base, id: 'signal', position: 'none', content: 'signal', should_scan: true },
    { ...base, id: 'prefix', position: 'before', content: 'Lead' },
    { ...base, id: 'suffix', position: 'after', content: 'Trail' },
  ]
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
  assert.deepEqual(rows.slice(0, 2), ['Lead', 'Trail'])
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

test('Before and after surround the main slot across role changes, disabled text, reordered blocks and absolute depth', async (t) => {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  t.after(() => store.close())
  const actor = store.characters.create({ name: 'Guide', greeting: 'History' })
  const injections: PromptInjection[] = [
    { ...base, id: 'left', position: 'before', role: 'user', content: 'L1' },
    { ...base, id: 'right', position: 'after', role: 'assistant', content: 'R1' },
    { ...base, id: 'left2', position: 'before', content: 'L2' },
    { ...base, id: 'right2', position: 'after', content: 'R2' },
  ]
  function session(where: 'before' | 'after' | 'depth' | 'disabled' | 'absent', large = false) {
    const { preset } = store.prompts.get('tavern')
    const main = preset.prompts.find((p) => p.identifier === 'main')!
    main.content = 'MAIN'
    main.role = 'system'
    if (where === 'depth') main.depth = 1
    if (large) preset.generation = { contextWindow: 1024, maxTokens: 128 }
    const history = { identifier: 'chatHistory', enabled: true }
    const slot = { identifier: 'main', enabled: where !== 'disabled' }
    preset.formats.newChat = ''
    preset.order = where === 'absent' ? [history] : where === 'after' ? [history, slot] : [slot, history]
    const chat = store.start(1, { actors: [actor.id], muted: [] }, { promptPreset: store.prompts.create(preset).id })
    return new ChatSession(store, chat, null, 'visible', {
      isMobile: false,
      injections: large ? [{ ...injections[0]!, content: 'word '.repeat(2000) }] : injections,
    })
  }
  const ask = { type: 'ask' as const, text: 'Question' }
  const view = (s: ChatSession) => s.preview('compatible/test', ask)
  const around = ['L2', 'L1', 'MAIN', 'R1', 'R2']
  const preview = view(session('before'))
  assert.deepEqual(
    preview.messages.map((m) => m.content),
    [...around, 'History', 'Question'],
  )
  assert.deepEqual(
    preview.messages.slice(0, 5).map((m) => m.role),
    ['system', 'user', 'system', 'assistant', 'system'],
  )
  for (const item of injections) assert.ok(preview.placements.some((p) => p.id === item.id && p.tokens > 0))
  assert.deepEqual(
    view(session('after')).messages.map((m) => m.content),
    ['History', 'Question', ...around],
  )
  assert.deepEqual(
    view(session('disabled')).messages.map((m) => m.content),
    ['L2', 'L1', 'R1', 'R2', 'History', 'Question'],
  )
  const depth = view(session('depth')).messages
  assert.deepEqual(
    depth.map((m) => m.content),
    ['History', 'L1\nL2\nMAIN\nR2\nR1', 'Question'],
  )
  assert.equal(depth[1]!.role, 'system')
  const absent = view(session('absent'))
  assert.deepEqual(
    absent.messages.map((m) => m.content),
    ['History', 'Question'],
  )
  assert.equal(absent.excluded.filter((e) => injections.some((i) => e.id === i.id)).length, 4)
  assert.throws(() => view(session('before', true)), { code: 'CONTEXT_BUDGET_EXCEEDED' })
})
