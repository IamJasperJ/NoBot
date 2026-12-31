import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fauxToolCall, fauxAssistantMessage as say } from '@earendil-works/pi-ai'
import type { ChatStore } from '../src/chats/store.ts'
import { ChatSession } from '../src/runtime/session.ts'
import { createWorkspace } from '../src/server/workspace.ts'
import { model, setup } from './hook-fixture.ts'

const shared = (value: string | null) => ({ characterId: null, name: 'weather', value })
const ask = { type: 'ask', text: 'Look.' } as const
const write = (value: string, scope = 'chat') =>
  say(fauxToolCall('set_variable', { scope, name: 'weather', value }), { stopReason: 'toolUse' })
function template(store: ChatStore, text: string) {
  const { preset } = store.prompts.get('tavern')
  preset.prompts.find((p) => p.identifier === 'main')!.content = text
  return store.prompts.create(preset).id
}

test('Only explicit writes update a chat, with revision, membership and scope checks', async (t) => {
  const { store, a, b } = setup(t)
  const service = createWorkspace(store)
  t.after(() => service.close())
  const chat = store.start(1, { actors: [a.id], muted: [] })
  const path = `http://localhost/api/worlds/1/chats/${chat.id}`
  const update = (revision: number, change: unknown, command?: string) =>
    service.app.request(path + (command ? '/commands' : '/variables'), {
      method: command ? 'POST' : 'PUT',
      headers: { 'content-type': 'application/json', 'x-nobot': '1' },
      body: JSON.stringify(command ? { revision, command } : { revision, change }),
    })
  assert.equal((await update(chat.revision, { ...shared('no'), characterId: b.id })).status, 400)
  assert.equal((await update(chat.revision, { ...shared('no'), name: 'bad key' })).status, 400)
  assert.equal((await update(chat.revision, shared('rain'))).status, 200)
  assert.equal((await update(chat.revision, shared('stale'))).status, 409)
  assert.equal((await update(chat.revision + 1, null, '/setvar name="A" weather sun')).status, 200)
  assert.equal((await update(chat.revision + 2, null, '/setvar weather snow')).status, 200)
  const read = async () => (await service.app.request(`${path}/variables`)).json()
  assert.deepEqual(await read(), {
    revision: chat.revision + 3,
    macros: false,
    tools: false,
    entries: [shared('snow'), { ...shared('sun'), characterId: a.id }],
  })
  assert.equal((await update(chat.revision + 3, null, '/delvar name=A weather')).status, 200)
  assert.deepEqual(store.variables.read(chat).entries, [shared('snow')])
  assert.deepEqual(store.variables.read(store.start(1, { actors: [a.id], muted: [] })).entries, [])
  assert.equal(store.history(chat).length, 0)
})

test('Preview, ordinary text, imported character fields and inactive template branches cannot persist writes', async (t) => {
  const { store, mock } = setup(t)
  const card = store.characters.create({ name: 'Alice', description: '{{setvar::fromcard::unsafe}}' })
  const promptPreset = template(
    store,
    '{{if false}}{{setvar::skipped::bad}}{{/if}}{{setvar::weather::sun}}Visible={{getvar::weather}}. {{setprivate::secret::{{char}}}}',
  )
  let chat = store.start(1, { actors: [card.id], muted: [] }, { promptPreset })
  chat = store.variables.update(chat, shared('rain'))
  const initial = new ChatSession(store, chat)
  assert.deepEqual(initial.preview(model, ask).tools, [])
  mock.setResponses([say('/setvar weather text {{setvar::weather::unsafe}}')])
  await initial.ask(model, '/setvar weather text {{setvar::weather::unsafe}}')
  chat = initial.currentChat!
  assert.deepEqual(store.variables.read(chat).entries, [shared('rain')])
  chat = store.variables.update(chat, { macros: true, tools: false })
  const session = new ChatSession(store, chat)
  const preview = await session.previewAsync(model, ask)
  assert.match(JSON.stringify(preview.messages), /Visible=sun/)
  assert.deepEqual(store.variables.read(chat).entries, [shared('rain')])
  mock.setResponses([say('summary'), say('draft'), say('ok')])
  await session.summarize(model)
  await session.impersonate(model)
  assert.deepEqual(store.variables.read(chat).entries, [shared('rain')])
  await session.ask(model, 'go')
  assert.deepEqual(store.variables.read(session.currentChat!).entries, [
    shared('sun'),
    { characterId: card.id, name: 'secret', value: 'Alice' },
  ])
})

test('Tools write once per speaker, follow the chosen branch and merge continuations without replay', async (t) => {
  const { store, mock, a } = setup(t)
  const promptPreset = template(store, 'Weather={{getvar::weather}}')
  let chat = store.start(1, { actors: [a.id], muted: [] }, { promptPreset })
  chat = store.variables.update(chat, shared('initial'))
  chat = store.variables.update(chat, { macros: false, tools: true })
  const session = new ChatSession(store, chat)
  assert.deepEqual(session.preview(model, ask).tools, ['set_variable'])
  assert.deepEqual(session.preview(model, { type: 'impersonate' }).tools, [])
  mock.setResponses([write('rain'), say('first'), write('wind'), say('next'), write('snow'), say('alternative')])
  await session.ask(model, 'go')
  const leaf = session.currentChat!.leaf!
  const current = () => store.variables.read(session.currentChat!).entries
  assert.deepEqual(current(), [shared('rain')])
  await session.extend(model)
  assert.equal(session.currentChat!.leaf, leaf)
  assert.deepEqual(current(), [shared('wind')])
  assert.match(JSON.stringify(session.preview(model, { type: 'retry', id: leaf }).messages), /Weather=initial/)
  await session.retry(model, leaf)
  const alternative = session.currentChat!.leaf!
  assert.deepEqual(current(), [shared('snow')])
  session.switchTo(leaf)
  assert.deepEqual(current(), [shared('wind')])
  const copy = await store.files.fork(session.currentChat!)
  assert.deepEqual(store.variables.read(copy), { entries: [shared('wind')], macros: false, tools: false })
  assert.deepEqual(store.variables.read(store.variables.update(copy, shared(null))).entries, [])
  session.switchTo(alternative)
  assert.deepEqual(current(), [shared('snow')])
  const truncated = store.truncate(session.currentChat!, alternative)
  assert.deepEqual(store.variables.read(truncated).entries, [shared('wind')])
  assert.deepEqual(store.variables.read(store.truncate(truncated, leaf)).entries, [shared('initial')])
})

test('Later speakers see only shared and own variables. A denied reply rolls the whole group back', async (t) => {
  const { store, world, roster, a, b, mock } = setup(t)
  const promptPreset = template(
    store,
    'Shared={{getvar::weather}}. Own={{getprivate::weather}}. {{setprivate::name::{{char}}}}',
  )
  let chat = store.start(world.id, roster, { promptPreset, mode: 'all' })
  chat = store.variables.update(chat, { macros: true, tools: true })
  chat = store.variables.update(chat, { ...shared('secret-b-weather'), characterId: b.id })
  const session = new ChatSession(store, chat)
  const before = store.variables.read(chat)
  const deny = store.hooks.use('commit', ({ index }) => index === 0)
  mock.setResponses([write('storm'), say('one'), say('two')])
  await assert.rejects(session.ask(model, 'go'), { code: 'HOOK_BLOCKED' })
  assert.deepEqual(store.variables.read(store.cursor(chat.id, world.id)), before)
  assert.equal(session.history().length, 0)
  deny()
  const wires: string[] = []
  mock.setResponses(
    [write('sun'), write('secret-a-weather', 'private'), say('first'), say('second')].map((reply) => (ctx) => {
      wires.push(JSON.stringify(ctx.messages))
      return reply
    }),
  )
  await session.ask(model, 'go')
  assert.doesNotMatch(wires[0]!, /secret-b-weather/)
  assert.match(wires[3]!, /Shared=sun. Own=secret-b-weather/)
  assert.doesNotMatch(wires[3]!, /secret-a-weather/)
  const entries = store.variables.read(session.currentChat!).entries
  assert.equal(entries.find((e) => e.name === 'name' && e.characterId === a.id)?.value, 'A')
  assert.equal(entries.find((e) => e.name === 'name' && e.characterId === b.id)?.value, 'B')
})

test('A cancelled or stale tool round cannot leave staged macro or tool writes behind', async (t) => {
  const { store, mock, a } = setup(t)
  const promptPreset = template(store, '{{setvar::weather::staged}}')
  let chat = store.start(1, { actors: [a.id], muted: [] }, { promptPreset })
  chat = store.variables.update(chat, { macros: true, tools: true })
  const session = new ChatSession(store, chat)
  const off = store.hooks.use('request', ({ request }) => {
    if (request === 2) session.stop()
  })
  mock.setResponses([write('rain')])
  await assert.rejects(session.ask(model, 'go'), { code: 'GENERATION_CANCELLED' })
  assert.deepEqual(store.variables.read(chat).entries, [])
  off()
  mock.setResponses([write('rain'), say('answer')])
  store.hooks.use('commit', () => {
    store.variables.update(chat, shared('concurrent'))
  })
  await assert.rejects(session.ask(model, 'go'), { code: 'CHAT_REOPEN_REQUIRED' })
  assert.deepEqual(store.variables.read(chat).entries, [shared('concurrent')])
})

test('Editing or hiding a message invalidates dependent automatic updates while preserving manual values', async (t) => {
  const { store, a, mock } = setup(t)
  let chat = store.start(1, { actors: [a.id], muted: [] })
  chat = store.variables.update(chat, { macros: false, tools: true })
  const session = new ChatSession(store, chat)
  mock.setResponses([write('sun'), say('first'), write('rain'), say('second')])
  await session.ask(model, 'go')
  const first = session.currentChat!.leaf!
  await session.ask(model, 'again')
  const manual = { characterId: null, name: 'day', value: 'morning' }
  chat = store.variables.update(session.currentChat!, manual)
  assert.deepEqual(store.variables.read(chat).entries, [manual, shared('rain')])
  const copy = await store.files.fork(chat)
  const alternate = store.edit(copy, copy.leaf!, 'a different ending').cursor
  assert.deepEqual(store.variables.read(alternate).entries, [manual, shared('sun')])
  chat = store.play.visibility(chat, first, true)
  assert.deepEqual(store.variables.read(chat).entries, [manual])
})

test('Unrecognized macro arguments and omitted preset blocks cannot write variables', async (t) => {
  const { store, mock, a } = setup(t)
  const { preset } = store.prompts.get('tavern')
  preset.prompts.find((p) => p.identifier === 'main')!.content =
    '{{unknown::{{setvar::unexpected::x}}}}{{if true}}{{setvar::weather::sun}}{{/if}}'
  preset.prompts.find((p) => p.identifier === 'enhanceDefinitions')!.content =
    '{{setvar::omitted::bad}}Unneeded instructions'
  preset.order.find((p) => p.identifier === 'enhanceDefinitions')!.enabled = true
  const promptPreset = store.prompts.create(preset).id
  let chat = store.start(1, { actors: [a.id], muted: [] }, { promptPreset })
  chat = store.variables.update(chat, { macros: true, tools: false })
  store.hooks.use('blocks', ({ blocks }) => [
    { index: blocks.findIndex((b) => b.id === 'enhanceDefinitions'), omit: true },
  ])
  const session = new ChatSession(store, chat)
  mock.setResponses([say('ok')])
  await session.ask(model, 'go')
  assert.deepEqual(store.variables.read(session.currentChat!).entries, [shared('sun')])
})

test('Worldbook assignments are staged once per reply and stay on the selected branch', async (t) => {
  const { store, mock } = setup(t)
  const actor = store.characters.create({
    name: 'K',
    characterBook: {
      entries: [
        { keys: ['go'], content: 'State={{getvar::weather}}', insertion_order: 100 },
        { keys: ['go'], content: '{{setvar::weather::{{roll::d1}}}}', insertion_order: 100 },
        { keys: ['never'], content: '{{setvar::unmatched::no}}' },
        { keys: ['go'], enabled: false, content: '{{setvar::disabled::no}}' },
      ],
    },
  })
  const chat = store.start(1, { actors: [actor.id], muted: [] })
  const session = new ChatSession(store, chat)
  const before = () => store.variables.read(session.currentChat!).entries
  const preview = session.preview(model, { type: 'ask', text: 'go' })
  assert.match(JSON.stringify(preview.messages), /State=1/)
  assert.deepEqual(before(), [])
  const deny = store.hooks.use('commit', () => false)
  mock.setResponses([say('denied'), say('done'), say('new')])
  await assert.rejects(session.ask(model, 'go'), { code: 'HOOK_BLOCKED' })
  assert.deepEqual(before(), [])
  deny()
  await session.ask(model, 'go')
  const original = session.currentChat!.leaf!
  assert.deepEqual(before(), [shared('1')])
  const block = store.hooks.use('lore', () => [])
  await session.retry(model, original)
  assert.deepEqual(before(), [])
  block()
  session.switchTo(original)
  assert.deepEqual(before(), [shared('1')])
  assert.deepEqual(store.variables.read(store.start(1, { actors: [actor.id], muted: [] })).entries, [])
})

test('World defaults can be shadowed without updating the shared document or affecting other sessions', async (t) => {
  const { store, mock, world, a } = setup(t)
  const start = () => store.start(world.id, { actors: [a.id], muted: [] })
  const chat = start()
  const other = start()
  const docs = store.variables.documents
  docs.update(chat, 'world', docs.read(chat, 'world').token, { name: 'weather', value: 'rain' })
  store.lore.add(world.id, [
    {
      keys: ['go'],
      content:
        'Before={{getvar::weather}} {{setvar::weather::snow}} After={{getvar::weather}} World={{getworldvar::weather}}',
    },
  ])
  const session = new ChatSession(store, chat)
  assert.match(
    JSON.stringify(session.preview(model, { type: 'ask', text: 'go' }).messages),
    /Before=rain\s+After=snow World=rain/,
  )
  mock.setResponses([say('done')])
  await session.ask(model, 'go')
  assert.deepEqual(store.variables.read(session.currentChat!).entries, [shared('snow')])
  assert.deepEqual(store.variables.read(other).entries, [])
  assert.equal(docs.read(other, 'world').values.weather, 'rain')
})

test('Assignments in rejected and omitted lore do not commit and template grants remain independent', async (t) => {
  const { store, a, mock } = setup(t)
  const { preset } = store.prompts.get('tavern')
  preset.order.find((p) => p.identifier === 'worldInfoAfter')!.enabled = false
  const promptPreset = store.prompts.create({ ...preset, loreBudget: 80 }).id
  const chat = store.start(1, { actors: [a.id], muted: [] }, { promptPreset })
  store.lore.add(
    1,
    [
      { constant: true, position: 'after', content: '{{setvar::inactive::no}}' },
      { constant: true, content: '{{setvar::omitted::no}}Remove' },
      { constant: true, content: `{{setvar::budget::no}}${'big '.repeat(500)}`, priority: 1 },
    ],
    chat,
  )
  store.hooks.use('blocks', ({ blocks }) =>
    blocks.filter((b) => b.id === 'lore').map(({ index }) => ({ index, omit: true })),
  )
  mock.setResponses([say('done')])
  const session = new ChatSession(store, chat)
  await session.ask(model, 'go')
  assert.deepEqual(store.variables.read(session.currentChat!).entries, [])
})

test('Continuation preserves earlier writes, marks the summary for review and later edits invalidate automatic state', async (t) => {
  const { store, mock, a } = setup(t)
  const chat = store.start(1, { actors: [a.id], muted: [] })
  const session = new ChatSession(store, store.variables.update(chat, { macros: false, tools: true }))
  mock.setResponses([write('rain'), say('First'), say(' more')])
  await session.ask(model, 'Look')
  const initial = store.play.saveSummary(session.currentChat!, 'Before the continuation')
  const next = new ChatSession(store, initial)
  await next.extend(model)
  const extended = next.currentChat!
  assert.equal(extended.leaf, initial.leaf)
  assert.deepEqual(store.variables.read(extended).entries, [shared('rain')])
  assert.partialDeepStrictEqual(store.play.summary(extended), { text: 'Before the continuation', needsReview: true })
  assert.doesNotMatch(JSON.stringify(next.preview(model, ask).messages), /Before the continuation/)
  const changed = store.edit(extended, extended.leaf!, 'Changed', false).cursor
  assert.deepEqual(store.variables.read(changed).entries, [])
})
