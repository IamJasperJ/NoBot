import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { type TestContext, test } from 'node:test'
import { fauxAssistantMessage as say } from '@earendil-works/pi-ai'
import { ChatStore } from '../src/chats/store.ts'
import { importPreset } from '../src/prompt/import.ts'
import { warmPrompt } from '../src/prompt/warmup.ts'
import { runSteps } from '../src/prompt/work.ts'
import { ChatSession } from '../src/runtime/session.ts'
import { model, setup } from './hook-fixture.ts'

const ask = { type: 'ask' as const, text: 'Continue' }
const compatible = 'compatible/long-history'
const rule = {
  name: 'Notes',
  pattern: '<note>.*?</note>',
  flags: 'gs',
  replacement: '',
  priority: 0,
  enabled: true,
  role: 'assistant' as const,
  scope: 'context' as const,
}
function scenario(t: TestContext) {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  t.after(() => store.close())
  const { preset } = importPreset({
    openai_max_context: 4096,
    openai_max_tokens: 512,
    prompts: [{ identifier: 'init', content: 'Test' }],
    prompt_order: [{ order: [{ identifier: 'init' }, { identifier: 'chatHistory' }] }],
  })
  const profile = store.prompts.create(preset)
  const history = Array.from({ length: 80 }, (_, i) => ({
    role: i % 2 ? ('assistant' as const) : ('user' as const),
    text: i % 2 ? `Reply ${i}. <note>${'Background information for this entry. '.repeat(24)}</note>` : `Request ${i}.`,
    timestamp: i + 1,
  }))
  const chat = store.start(1, { actors: [], muted: [] }, { promptPreset: profile.id, model: compatible }, null, history)
  const preview = (limit: number | null, changes?: Map<number, string | null>) =>
    new ChatSession(
      store,
      chat,
      limit,
      'visible',
      changes ? { history: changes, isMobile: false } : undefined,
    ).previewAsync(compatible, ask)
  return { store, chat, preview, profile }
}

test('The budget follows projected content across pages while explicit limits and source messages stay intact', async (t) => {
  const { store, chat, preview } = scenario(t)
  const rows = store.timeline.page(chat, undefined, 100)
  const shortened = new Map(rows.filter((m) => m.role === 'assistant' && m.id < 76).map((m) => [m.id, null]))
  const before = await preview(null)
  assert.ok(before.coverage!.unloaded > 0)
  const filtered = await preview(null, shortened)
  assert.deepEqual(filtered.messages, (await preview(80, shortened)).messages)
  assert.equal(filtered.coverage!.included, 43)
  assert.equal(filtered.coverage!.removed, 37)
  store.regex.change(chat, 0, undefined, rule)
  const cleaned = await preview(null)
  assert.deepEqual(cleaned.messages, (await preview(80)).messages)
  assert.equal(cleaned.coverage!.included, 80)
  assert.equal((await preview(12)).coverage!.included, 12)
  assert.deepEqual(store.timeline.page(chat, undefined, 100), rows)
  assert.doesNotMatch(JSON.stringify(cleaned.messages), /<note>/)
})

test('A native history filter is applied once, before counting, without exposing omitted lines to counters', async (t) => {
  const { store, preview } = scenario(t)
  const values: string[] = []
  let calls = 0
  store.hooks.registerTokenCounter(compatible, (text) => {
    values.push(text)
    return 16
  })
  store.hooks.use('history', ({ messages }) => {
    calls++
    return messages.flatMap((m, i) => (m.role === 'user' ? [i] : []))
  })
  const out = await preview(null)
  assert.equal(calls, 1)
  assert.equal(out.coverage?.included, 40)
  assert.doesNotMatch(values.join(' '), /Background/)
})

test('Receipts locate the first retained floor when a middle row is omitted', async (t) => {
  const { store, mock } = setup(t)
  const chat = store.start(
    1,
    { actors: [], muted: [] },
    {},
    null,
    ['start', 'one', 'middle', 'two'].map((text, i) => ({ role: i % 2 ? 'assistant' : 'user', text, timestamp: i })),
  )
  const rows = store.timeline.page(chat)
  mock.setResponses([say('OK')])
  const session = new ChatSession(store, chat, null, 'visible', {
    isMobile: false,
    history: new Map([[rows[2]!.id, null]]),
  })
  await session.ask(model, 'Next')
  const saved = session.currentChat!
  assert.equal(store.macros(saved).message('{{firstIncludedMessageId}}', 'user'), '0')
  assert.equal(store.reports(saved, saved.leaf!)[0]?.coverage?.removed, 1)
})

test('Rechecking unrelated writes never reopens card bodies, lore or presets, including at commit', async (t) => {
  const { store, a, mock } = setup(t)
  const chat = store.start(1, { actors: [a.id], muted: [] })
  const other = store.start(1, { actors: [], muted: [] })
  store.lore.add(1, [{ constant: true, content: 'Scene' }], chat)
  const books = t.mock.method(store.lore, 'promptSteps')
  const presets = t.mock.method(store.prompts, 'forPrompt')
  const members = t.mock.method(store.participants, 'list')
  mock.setResponses([
    () => {
      store.lore.add(1, [{ constant: true, content: 'Other' }], other)
      store.play.append(other, { kind: 'player', text: 'Other chat' })
      return say('Answer')
    },
  ])
  await new ChatSession(store, chat, null, 'visible').ask(model, 'Ask')
  assert.equal(books.mock.callCount(), 1)
  assert.equal(presets.mock.callCount(), 1)
  assert.equal(members.mock.callCount(), 1)
})

test('Version checks detect active bindings, world overrides, variables, presets, rules and character edits', (t) => {
  const { store, a, world } = setup(t)
  const preset = store.prompts.create(store.prompts.get('world').preset)
  const chat = store.start(world.id, { actors: [a.id], muted: [] }, { promptPreset: preset.id })
  const watch = () => store.prompts.snapshot(world.id, chat, [a.id])
  const change = (write: () => void) => {
    const check = watch()
    write()
    assert.throws(check, { code: 'PROMPT_CONTEXT_CONFLICT' })
  }
  const book = store.books.create(world.id, { name: 'Library' })
  change(() => store.books.link(world.id, book.id, 1, chat.id, true))
  change(() => store.books.rename(world.id, book.id, 2, { name: 'New', description: '' }, chat.id))
  change(() => store.cast.update(world.id, a.id, { name: 'Other' }))
  change(() => store.characters.update(a.id, { description: 'Revised' }))
  change(() => store.prompts.update(preset.id, preset.revision, { ...preset.preset, name: 'Changed' }))
  change(() => store.regex.change(chat, 0, undefined, rule))
  for (const scope of ['global', 'preset', 'world'] as const) {
    const { token } = store.variables.documents.read(chat, scope)
    change(() => store.variables.documents.update(chat, scope, token, { name: 'x', value: 'y' }))
  }
})

test('Warming a selected chat never invokes callbacks and does not publish variable writes or advance a branch', async (t) => {
  const { store, chat, preview, profile } = scenario(t)
  const calls: string[] = []
  store.hooks.use('history', () => {
    calls.push('history')
  })
  store.hooks.use('lore', () => {
    calls.push('lore')
  })
  store.hooks.registerTokenCounter(compatible, () => {
    calls.push('counter')
    return 10
  })
  store.lore.add(1, [{ constant: true, content: '{{setvar::a::b}}' }], chat)
  await runSteps(warmPrompt(store, chat), new AbortController().signal)
  assert.deepEqual(calls, [])
  assert.deepEqual(store.variables.read(chat).entries, [])
  assert.deepEqual(store.cursor(chat.id), chat)
  store.prompts.update(profile.id, profile.revision, { ...profile.preset, name: 'Revised' })
  assert.equal((await preview(null)).presetName, 'Revised')
})

test('Idle precomputation covers both pages, stops at the selected branch and never calls the model', async (t) => {
  const { store, chat } = scenario(t)
  const { completionCounter } = await import('../src/prompt/encoding.ts')
  const counter = completionCounter('long-history')
  const batches = t.mock.method(counter, 'measureMany')
  await runSteps(warmPrompt(store, chat), new AbortController().signal)
  const fragments = batches.mock.calls.flatMap((x) => x.arguments[0])
  assert.ok(fragments.some((s) => s.startsWith('Request 0.')))
  assert.ok(fragments.some((s) => s.startsWith('Reply 79.')))
  assert.ok(counter.measure('Request 0.').next().done)
  assert.equal(store.cursor(chat.id).leaf, chat.leaf)
})

test('An old pathological match outside a filled window cannot abort the current turn', async (t) => {
  const { store } = scenario(t)
  const lines = [`${'a'.repeat(90)}!`, ...Array.from({ length: 15 }, (_, i) => `Reply ${i} ${'word '.repeat(700)}`)]
  const preset = store.prompts.create({
    ...store.prompts.get('tavern').preset,
    generation: { contextWindow: 2048, maxTokens: 512 },
  })
  const chat = store.start(
    1,
    { actors: [], muted: [] },
    { promptPreset: preset.id },
    null,
    lines.map((text, i) => ({ role: 'assistant', text, timestamp: i })),
  )
  store.regex.change(chat, 0, undefined, { ...rule, pattern: '^(a+)+$' })
  const preview = await new ChatSession(store, chat, null, 'visible').previewAsync(compatible, ask)
  assert.ok(preview.coverage!.unloaded > 0)
  assert.doesNotMatch(JSON.stringify(preview.messages), /a{90}/)
})
