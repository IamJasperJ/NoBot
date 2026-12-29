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

async function setup(t: TestContext) {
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
