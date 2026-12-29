import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { type TestContext, test } from 'node:test'
import { browserContext, type Operation } from '../shared/generation.ts'
import { ChatStore } from '../src/chats/store.ts'
import { ChatSession } from '../src/runtime/session.ts'
import { createWorkspace } from '../src/server/workspace.ts'

const model = 'compatible/local'
const ask = { type: 'ask' as const, text: 'lighthouse' }
const denied = { code: 'PLUGIN_ACCESS_DENIED' }

async function setup(t: TestContext, history?: Parameters<ChatStore['start']>[4]) {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  const service = createWorkspace(store)
  t.after(() => service.close())
  const { plugins, panels } = service
  const actor = store.characters.create({ name: 'Mina' })
  const preset = store.prompts.get('tavern').preset
  preset.prompts.find((p) => p.identifier === 'main')!.content = 'Last input = {{lastUserMessage}}'
  const profile = store.prompts.create(preset)
  const chat = store.start(
    1,
    { actors: [actor.id], muted: [] },
    {
      promptPreset: profile.id,
      authorNote: { text: 'anchor', depth: 3, role: 'system', interval: 1, order: 100 },
    },
    null,
    history ??
      ['first', 'reply', 'second', 'tail'].map((text, i) => ({
        role: i % 2 ? 'assistant' : 'user',
        text,
        timestamp: 100 + i,
      })),
  )
  const rows = store.timeline.page(chat)
  async function grant(id: string, history: boolean) {
    await plugins.register({ id, name: id, apiVersion: 1, version: '1' }, async () => ({
      activate({ panel }) {
        panel({
          title: 'Filters',
          html: '<main></main>',
          permissions: ['messages.read'],
          filters: history ? ['dialogue', 'history'] : ['dialogue'],
        })
      },
    }))
    await plugins.update(id, { enabled: true, revision: 0, values: {} })
    return panels.open(chat, id, 1, ['messages.read']).token
  }
  const token = await grant('history-editor', true)
  function context(operation: Operation, history: { id: number; text: string | null }[], access = token) {
    return panels.context(
      chat,
      operation,
      browserContext.parse({ isMobile: false, projection: { tokens: [access], history } }),
    )
  }
  return { store, chat, rows, grant, token, context, panels }
}

test('Transient history filters preserve source, keyword scan, injection depth and branch coverage', async (t) => {
  const { store, chat, rows, token, panels } = await setup(t)
  store.lore.add(1, [{ keys: ['lighthouse'], content: 'shore signal' }], chat)
  const browser = panels.context(chat, ask, {
    isMobile: false,
    projection: {
      tokens: [token],
      dialogue: { text: 'alternate input' },
      history: [
        { id: rows[1]!.id, text: 'edited reply' },
        { id: rows[2]!.id, text: null },
      ],
    },
  })
  const session = new ChatSession(store, chat, null, 'visible', browser)
  const preview = await session.previewAsync(model, ask)
  const lines = preview.messages.map((m) => m.content)
  assert.ok(lines.includes('Last input = alternate input'))
  assert.match(lines.join(' '), /shore signal/)
  assert.doesNotMatch(lines.join(' '), /second|lighthouse/)
  assert.equal(lines.at(-1), 'alternate input')
  assert.equal(lines[lines.indexOf('edited reply') + 1], 'anchor')
  assert.partialDeepStrictEqual(preview.coverage, { included: 3, total: 4, trimmed: 0, filtered: 0, removed: 1 })
  assert.deepEqual(store.timeline.page(chat), rows)
  assert.match(JSON.stringify(session.preview(model, ask).messages), /edited reply/)
  const clean = new ChatSession(store, chat, null, 'visible').preview(model, ask)
  assert.ok(clean.messages.some((m) => m.content === 'second'))
  assert.equal(clean.coverage?.removed, undefined)
})

test('History edits on a swipe stop at the parent and require a live history grant', async (t) => {
  const { store, chat, rows, grant, context, panels, token } = await setup(t)
  const swipe = { type: 'retry' as const, mode: 'swipe' as const, id: chat.leaf! }
  const changes = [{ id: rows[0]!.id, text: null }]
  const session = new ChatSession(store, chat, null, 'visible', context(swipe, changes))
  const view = session.preview(model, swipe)
  assert.partialDeepStrictEqual(view.coverage, { total: 3, included: 2, removed: 1, first: rows[1]!.id })
  assert.doesNotMatch(JSON.stringify(view.messages), /first|tail/)
  const plain = await grant('dialogue-only', false)
  assert.throws(() => context(swipe, changes, plain), denied)
  assert.throws(() => context(swipe, [{ id: chat.leaf!, text: null }]), denied)
  assert.throws(() => context({ ...swipe, id: rows[1]!.id }, [{ id: rows[2]!.id, text: null }]), denied)
  assert.throws(() => context({ type: 'continue' }, [{ id: chat.leaf!, text: null }]), denied)
  assert.throws(() => context({ type: 'summarize' }, changes), denied)
  assert.throws(() => context(swipe, [{ id: 999, text: 'out of scope' }]), denied)
  assert.throws(() => context(swipe, [...changes, ...changes]))
  panels.revoke(token, 1, chat.id, 'history-editor')
  assert.throws(() => context(swipe, changes), denied)
})

test('An older retry reads a window ending at its target, isolated from later and excluded messages', async (t) => {
  const { store, chat } = await setup(t)
  const current = store.play.visibility(chat, chat.leaf! - 1, true)
  const window = store.timeline.pluginHistory(current, 2, chat.leaf! - 2)
  assert.equal(window.total, 2)
  assert.deepEqual(
    window.messages.map((m) => m.text),
    ['first', 'reply'],
  )
  assert.throws(() => store.timeline.pluginHistory(current, 2, chat.leaf! - 1), { code: 'MESSAGE_NOT_FOUND' })
  assert.throws(() => store.timeline.pluginHistory(current, 2, 999), { code: 'MESSAGE_NOT_FOUND' })
  assert.equal(store.cursor(current.id, 1).leaf, current.leaf)
})

test('Chat completions normalize carriage returns only for the outgoing card and dialogue', (t) => {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  t.after(() => store.close())
  const actor = store.characters.create({ name: 'Author', description: 'Role\r\nTitle', greeting: 'Earlier\r\nline' })
  const chat = store.start(1, { actors: [actor.id], muted: [] }, {}, 0)
  const original = store.timeline.page(chat)
  const view = new ChatSession(store, chat, null, 'visible').preview(model, { type: 'ask', text: 'Next\r\nline' })
  const sent = view.messages.map((m) => m.content).join('\n')
  assert.doesNotMatch(sent, /\r/)
  assert.match(sent, /Role\nTitle/)
  assert.match(sent, /Earlier\nline/)
  assert.match(sent, /Next\nline/)
  assert.equal(store.characters.get(actor.id).description, 'Role\r\nTitle')
  assert.deepEqual(store.timeline.page(chat), original)
})

test('Role retention spans paged reads, character and row limits without changing lore or historical branches', async (t) => {
  for (const [size, chars] of [
    [254, 0],
    [256, 0],
    [257, 0],
    [300, 0],
    [40, 14500],
  ] as const) {
    const data = Array.from({ length: size }, (_, i) => ({
      role: i % 2 ? ('assistant' as const) : ('user' as const),
      text: `${(i % 2 ? 'reply-' : 'user-') + i} ${'x'.repeat(chars)}`,
      timestamp: i + 1,
    }))
    const { store, chat, token, panels } = await setup(t, data)
    const measured: string[] = []
    store.hooks.registerTokenCounter(model, (text) => {
      measured.push(text)
      return 4
    })
    const window = store.timeline.pluginHistory(chat, 256)
    const outside = size - window.messages.length
    assert.equal(outside > 0, size > 256 || chars > 0)
    const options = { isMobile: false, projection: { tokens: [token], retain: { user: 1 } } }
    const projection = panels.context(chat, ask, browserContext.parse(options))
    const session = new ChatSession(store, chat, null, 'visible', projection)
    const view = await session.previewAsync(model, ask)
    assert.equal(view.messages.filter((m) => m.role === 'user').length, 2)
    assert.equal(view.messages.filter((m) => m.role === 'assistant').length, Math.floor(size / 2))
    assert.equal(view.coverage?.removed, Math.ceil(size / 2) - 1)
    assert.equal(view.coverage?.outsideWindow ?? 0, Math.floor(outside / 2))
    assert.equal(view.coverage?.trimmed, 0)
    assert.ok(!measured.some((m) => m.startsWith('user-0 ')))
    assert.deepEqual(session.preview(model, ask).coverage, view.coverage)
    assert.deepEqual(store.timeline.pluginHistory(chat, 256), window)
    const previous = window.messages.findLast((m) => m.role === 'assistant' && m.id < chat.leaf! - 2)!
    const swipe = { type: 'retry' as const, mode: 'swipe' as const, id: previous.id }
    const retry = new ChatSession(store, chat, null, 'visible', panels.context(chat, swipe, options)).preview(
      model,
      swipe,
    )
    const last = retry.messages.filter((m) => m.role === 'user')
    assert.equal(last.length, 1)
    assert.ok(last[0]?.content.startsWith(`user-${previous.index - 1} `))
    assert.ok(retry.coverage!.last! < previous.id)
    assert.deepEqual(store.cursor(chat.id), chat)
    if (outside) {
      const read = panels.execute(chat, 'history-editor', {
        token,
        revision: chat.revision,
        op: 'messages.read',
        args: { limit: 256, outline: true },
      }).result
      assert.ok(read && typeof read === 'object' && 'earlier' in read)
      assert.equal(
        read.earlier,
        data
          .slice(0, outside)
          .map((row) => (row.role === 'user' ? 'u' : 'a'))
          .join(''),
      )
      assert.doesNotMatch(JSON.stringify(read), /user-0 /)
      const positional = (mask: string) =>
        panels.context(
          chat,
          ask,
          browserContext.parse({ isMobile: false, projection: { tokens: [token], omitEarlier: mask } }),
        )
      assert.throws(() => positional('1'.repeat(outside + 1)), denied)
      assert.throws(() => positional('y'.repeat(outside)))
      const exact = new ChatSession(store, chat, null, 'visible', positional('1'.padEnd(outside, '0'))).preview(
        model,
        ask,
      )
      assert.equal(exact.coverage?.removed, 1)
      assert.equal(exact.coverage?.outsideWindow ?? 0, outside - 1)
      assert.equal(
        exact.messages.some((m) => m.content.startsWith('user-0 ')),
        false,
      )
      const local = {
        isMobile: false,
        projection: { tokens: [token], history: [{ id: window.messages[2]!.id, text: null }] },
      }
      const sparse = new ChatSession(store, chat, null, 'visible', panels.context(chat, ask, local)).preview(model, ask)
      assert.equal(sparse.coverage?.outsideWindow, outside)
      assert.equal(sparse.coverage?.removed, 1)
    }
  }
})

test('Only history grants can request retention and continuations keep the current reply', async (t) => {
  const { store, chat, panels, grant, token } = await setup(t)
  const plain = await grant('no-retention', false)
  const projection = (user: number, assistant: number, key = token) =>
    browserContext.parse({
      isMobile: false,
      projection: { tokens: [key], retain: { user, assistant } },
    })
  assert.throws(() => projection(257, 0))
  assert.throws(() => projection(-1, 1))
  assert.throws(() => panels.context(chat, ask, projection(1, 1, plain)), denied)
  assert.throws(
    () =>
      panels.execute(chat, 'no-retention', {
        token: plain,
        revision: chat.revision,
        op: 'messages.read',
        args: { limit: 256, outline: true },
      }),
    denied,
  )
  assert.throws(() => panels.context(chat, { type: 'continue' }, projection(1, 0)), denied)
  assert.throws(() => panels.context(chat, { type: 'summarize' }, projection(1, 0)), denied)
  store.lore.add(1, [{ keys: ['second'], content: 'keyword retained', scanDepth: 5 }], chat)
  const view = new ChatSession(store, chat, null, 'visible', panels.context(chat, ask, projection(0, 1))).preview(
    model,
    ask,
  )
  assert.equal(view.coverage?.included, 1)
  assert.equal(view.coverage?.removed, 3)
  assert.ok(view.messages.some((m) => m.content.includes('keyword retained')))
  assert.ok(!view.messages.some((m) => m.content === 'second'))
})

test('The public projection masks hidden floors without moving earlier references or changing model depth', async (t) => {
  const data = Array.from({ length: 261 }, (_, i) => ({
    role: i % 2 ? ('assistant' as const) : ('user' as const),
    text: `item-${i}.`,
    timestamp: i + 1,
    excluded: i === 0 || i === 2 || i === 260,
  }))
  const { store, chat, panels, token } = await setup(t, data)
  const window = store.timeline.pluginHistory(chat, 256)
  assert.equal(window.total, 261)
  assert.equal(window.start, 4)
  assert.equal(window.messages[0]?.index, 4)
  assert.equal(window.messages.at(-1)?.index, 259)
  const raw = panels.execute(chat, 'history-editor', {
    token,
    op: 'messages.read',
    revision: chat.revision,
    args: { limit: 256, outline: true },
  }).result
  assert.partialDeepStrictEqual(raw, { earlier: 'haha', start: 4, total: 261 })
  const scope = panels.context(
    chat,
    ask,
    browserContext.parse({ isMobile: false, projection: { tokens: [token], omitEarlier: '1110' } }),
  )
  assert.ok(scope)
  assert.equal(scope.history?.size, 1)
  assert.deepEqual([...scope.history!.keys()], [store.timeline.pluginHistory(chat, 261).messages[0]!.id])
  const view = await new ChatSession(store, chat, null, 'visible', scope).previewAsync(model, ask)
  assert.equal(view.coverage?.total, 258)
  assert.equal(view.coverage?.removed, 1)
  assert.ok(view.messages.some((m) => m.content === 'item-3.'))
  assert.doesNotMatch(JSON.stringify(view.messages), /item-(?:0|1|2|260)\./)
})
