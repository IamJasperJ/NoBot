import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { contentText } from '@earendil-works/pi-ai'
import { type ChatCursor, ChatStore } from '../src/chats/store.ts'
import { createWorkspace } from '../src/server/workspace.ts'

test('New chat previews resolve bindings, preserve macro indices and use the player chosen before creation', async (t) => {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  const api = createWorkspace(store)
  t.after(() => api.close())
  const actor = store.characters.create({
    name: 'Kai',
    greeting: '{{noop}}',
    alternateGreetings: ['<USER> and {{char}}', '{{USER}} trusts {{user}}.'],
    v3: { nickname: 'K', group_only_greetings: ['Only groups'] },
  })
  const primary = store.characters.create({ name: 'Lin' })
  const bound = store.characters.create({ name: 'Lee' })
  const url = `http://localhost/api/worlds/1/cast/${actor.id}/greetings`
  const preview = async (query = '') => {
    const result = await api.app.request(url + query)
    assert.equal(result.status, 200)
    return (await result.json()) as ReturnType<ChatStore['previewGreetings']>
  }
  const unbound = await preview()
  assert.equal(unbound.player, null)
  assert.deepEqual(unbound.lines, [
    { index: 1, text: 'User and K' },
    { index: 2, text: 'User trusts User.' },
  ])
  store.preferences.update({ defaultPersona: primary.id })
  assert.equal((await preview()).player, primary.id)
  store.personas.bind(1, actor.id, bound.id, 0)
  assert.equal((await preview()).lines[1]?.text, 'Lee trusts Lee.')
  assert.deepEqual(await preview('?player=none'), unbound)
  const selection = await preview(`?player=${primary.id}`)
  assert.equal(selection.player, primary.id)
  assert.equal(store.selectedChatId(1), null)
  const chosen = selection.lines[1]!
  const chat = store.start(1, { actors: [actor.id], muted: [], player: selection.player }, {}, chosen.index)
  assert.equal(store.history(chat)[0]?.content, chosen.text)
  assert.equal(store.personas.get(1, actor.id).player, bound.id)
  assert.equal((await api.app.request(`${url}?player=${actor.id}`)).status, 400)
})

test('Opening previews share the real world visibility and filters without a fabricated chat', (t) => {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  t.after(() => store.close())
  const actor = store.characters.create({ name: 'A', greeting: '{{user}} {{char}} {{persona}}' })
  const player = store.characters.create({ name: 'P', description: 'Private', publicDescription: 'Public' })
  store.preferences.update({ defaultPersona: player.id })
  const world = store.worlds.create('World')
  const cast = store.cast.add(world.id, actor.id)
  store.cast.update(world.id, actor.id, { name: 'Narrator' }, cast.revision)
  assert.throws(() => store.previewGreetings(world.id, actor.id, player.id), { code: 'WORLD_CHARACTER_REQUIRED' })
  assert.equal(store.previewGreetings(world.id, actor.id).player, null)
  const persona = store.cast.add(world.id, player.id)
  store.cast.update(world.id, player.id, { name: 'Sailor' }, persona.revision)
  const calls: (number | null)[] = []
  store.hooks.api.use(
    'message',
    (ctx) => {
      calls.push(ctx.chatId)
      return `${ctx.text}!`
    },
    { worldId: world.id, characterId: actor.id },
  )
  const peek = store.previewGreetings(world.id, actor.id)
  assert.deepEqual(peek.lines, [{ index: 0, text: 'Sailor Narrator Public!' }])
  const chat = store.start(world.id, { actors: [actor.id], muted: [] }, {}, 0)
  assert.equal(store.history(chat)[0]?.content, peek.lines[0]?.text)
  assert.deepEqual(calls, [null, chat.id])
})

test('New chats and existing branches keep the same indices across empty macro results', (t) => {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  t.after(() => store.close())
  const actor = store.characters.create({
    name: 'A',
    greeting: '{{noop}}',
    alternateGreetings: ['First', '{{persona}}', 'Last'],
  })
  const roster = { actors: [actor.id], muted: [] }
  const preview = store.previewGreetings(1, actor.id)
  assert.equal(preview.selectable, true)
  assert.deepEqual(preview.lines, [
    { index: 1, text: 'First' },
    { index: 3, text: 'Last' },
  ])
  const chat = store.start(1, roster)
  assert.deepEqual(store.greetings(chat).lines, preview.lines)
  for (const index of [0, 2, -2, 4]) {
    assert.throws(() => store.chooseGreeting(chat, index), { code: 'INVALID_GREETING' })
    assert.throws(() => store.start(1, roster, {}, index), { code: 'INVALID_GREETING' })
  }
  const last = store.chooseGreeting(chat, 3)
  assert.equal(store.history(last)[0]?.content, 'Last')
  assert.equal(store.chooseGreeting(last, 1).leaf, chat.leaf)
})

test('Preview selection follows the templates, even when the current persona makes every line empty', (t) => {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  t.after(() => store.close())
  const actor = store.characters.create({ name: 'A', greeting: '{{persona}}' })
  const player = store.characters.create({ name: 'P', description: 'Reader' })
  assert.deepEqual(store.previewGreetings(1, actor.id), { player: null, selectable: true, lines: [] })
  assert.deepEqual(store.previewGreetings(1, actor.id, player.id).lines, [{ index: 0, text: 'Reader' }])
  store.characters.update(actor.id, { greeting: 'Plain' })
  const world = store.worlds.create('Other')
  store.cast.add(world.id, actor.id)
  assert.equal(store.previewGreetings(world.id, actor.id).selectable, false)
  assert.throws(() => store.previewGreetings(world.id, actor.id, player.id), { code: 'WORLD_CHARACTER_REQUIRED' })
})

test('Opening and switching expand only the required templates in a large card', (t) => {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  t.after(() => store.close())
  const calls: string[] = []
  store.hooks.api.registerMacro('demo.line', ({ args }) => {
    calls.push(args[0]!)
    return args[0]
  })
  const actor = store.characters.create({
    name: 'A',
    greeting: '{{demo.line::first}}',
    alternateGreetings: Array.from({ length: 99 }, (_, i) => `{{demo.line::${i + 1}}}`),
  })
  const roster = { actors: [actor.id], muted: [] }
  const chat = store.start(1, roster)
  assert.deepEqual(calls, ['first'])
  const last = store.chooseGreeting(chat, 99)
  assert.equal(store.history(last)[0]?.content, '99')
  store.start(1, roster, {}, 81)
  assert.deepEqual(calls, ['first', '99', '81'])
})

function selectOpening(store: ChatStore, chat: ChatCursor, anchor: number, index: number) {
  const item = store.greetingOptions(chat, anchor)?.items.find((choice) => choice.index === index)
  assert.ok(item)
  return store.chooseGreeting(chat, index, undefined, { anchor, source: item.source })
}

test('Greeting navigation keeps sparse template indices and reuses each saved story by source', async (t) => {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  t.after(() => store.close())
  let current = 'Original'
  store.hooks.api.registerMacro('demo.opening', () => current)
  const actor = store.characters.create({
    name: 'Guide',
    greeting: '{{noop}}',
    alternateGreetings: ['{{demo.opening}}', '{{noop}}', 'Same', 'Same'],
  })
  const first = store.start(1, { actors: [actor.id], muted: [] })
  const anchor = first.leaf!
  const options = store.greetingOptions(first, anchor)!
  assert.equal(options.current, 1)
  assert.deepEqual(
    options.items.map((row) => row.index),
    [1, 3, 4],
  )
  assert.notEqual(options.items[1]!.source, options.items[2]!.source)
  assert.equal(store.alternatives(first, anchor).length, 1)

  const story = store.play.append(first, { kind: 'player', text: 'Previous story' }).cursor
  current = 'Changed'
  const next = selectOpening(store, story, anchor, 3)
  assert.equal(store.greetingOptions(next, anchor), null)
  const last = selectOpening(store, next, next.leaf!, 4)
  assert.notEqual(last.leaf, next.leaf)
  assert.equal(store.history(last)[0]!.content, 'Same')
  assert.equal(store.greetingOptions(last, last.leaf!)!.current, 4)
  const newer = store.play.append(last, { kind: 'player', text: 'New story' }).cursor
  current = ''
  const original = selectOpening(store, newer, last.leaf!, 1)
  current = 'Changed'
  assert.equal(original.leaf, anchor)
  assert.equal(store.history(original)[0]!.content, 'Original')
  assert.equal(store.alternatives(original, anchor).length, 3)
  const old = store.switchTo(original, story.leaf!, false).cursor
  assert.deepEqual(
    store.history(old).map((row) => row.content),
    ['Original', 'Previous story'],
  )
  const restored = store.switchTo(old, newer.leaf!, false).cursor
  assert.deepEqual(
    store.history(restored).map((row) => row.content),
    ['Same', 'New story'],
  )

  const copy = await store.files.fork(restored)
  const copiedAnchor = store.timeline.page(copy)[0]!.id
  assert.notEqual(copiedAnchor, last.leaf)
  assert.equal(store.greetingOptions(copy, copiedAnchor)!.current, 4)
  const copiedFirst = selectOpening(store, copy, copiedAnchor, 1)
  assert.notEqual(copiedFirst.leaf, anchor)
  assert.equal(store.history(copiedFirst)[0]!.content, 'Changed')
  assert.equal(store.cursor(restored.id, 1).leaf, newer.leaf)
})

test('Card reordering preserves identity, rejects stale choices and does not infer origins from imported text', (t) => {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  t.after(() => store.close())
  const actor = store.characters.create({ name: 'Guide', greeting: 'First', alternateGreetings: ['Second'] })
  const roster = { actors: [actor.id], muted: [] }
  const chat = store.start(1, roster)
  const anchor = chat.leaf!
  const source = store.greetingOptions(chat, anchor)!.items[1]!.source
  store.characters.update(actor.id, { greeting: 'Second', alternateGreetings: ['First'] })
  assert.equal(store.greetingOptions(chat, anchor)!.current, 1)
  assert.throws(() => store.chooseGreeting(chat, 1, undefined, { anchor, source }), { code: 'INVALID_GREETING' })
  assert.deepEqual(store.cursor(chat.id, 1), chat)
  const oldSelection = store.greetingOptions(chat, anchor)!.items[1]!
  const second = selectOpening(store, chat, anchor, 0)
  assert.equal(store.history(second)[0]!.content, 'Second')
  store.characters.update(actor.id, { greeting: 'Replacement', alternateGreetings: ['First'] })
  assert.equal(store.greetingOptions(second, second.leaf!), null)
  assert.throws(
    () => store.chooseGreeting(second, 1, undefined, { anchor: second.leaf!, source: oldSelection.source }),
    { code: 'INVALID_GREETING' },
  )
  assert.equal(store.history(second)[0]!.content, 'Second')

  const imported = store.start(1, roster, {}, undefined, [
    { name: 'Guide', role: 'assistant', text: 'Replacement', timestamp: 1 },
  ])
  assert.equal(store.greetingOptions(imported, imported.leaf!), null)
  const fresh = store.chooseGreeting(imported, 0)
  assert.notEqual(fresh.leaf, imported.leaf)
  assert.equal(store.history(imported)[0]!.content, 'Replacement')
})

test('An ensemble changes one speaker in place and freezes the whole opening after a player turn', (t) => {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  t.after(() => store.close())
  const a = store.characters.create({ name: 'A', greeting: 'Welcome' })
  const b = store.characters.create({ name: 'B', greeting: 'Solo', v3: { group_only_greetings: ['Team'] } })
  const chat = store.start(1, { actors: [a.id, b.id], muted: [] })
  const before = store.timeline.page(chat)
  const anchor = before[1]!.id
  const options = store.greetingOptions(chat, anchor)!
  assert.deepEqual(
    options.items.map((row) => row.index),
    [0, 1],
  )
  const other = options.items.find((row) => row.index !== options.current)!
  const next = selectOpening(store, chat, anchor, other.index)
  const expected = other.index === 1 ? 'Team' : 'Solo'
  assert.equal(next.leaf, chat.leaf)
  assert.equal(next.revision, chat.revision + 1)
  const after = store.timeline.page(next)
  assert.deepEqual(after[0], before[0])
  assert.deepEqual(after[1], { ...before[1], content: expected })
  assert.deepEqual(
    store.transcript(next).map((m) => contentText(m.content)),
    ['Welcome', expected],
  )
  assert.equal(store.greetingOptions(next, anchor)!.current, other.index)
  const story = store.play.append(next, { kind: 'player', text: 'Begin' }).cursor
  assert.equal(store.greetingOptions(story, anchor), null)
  assert.throws(() => store.chooseGreeting(story, other.index, undefined, { anchor, source: other.source }), {
    code: 'INVALID_GREETING',
  })
  assert.deepEqual(
    store.history(story).map((m) => m.content),
    ['Welcome', expected, 'Begin'],
  )
})

test('Linear worlds allow an initial choice without creating a branch and protect edits and later dialogue', (t) => {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  t.after(() => store.close())
  const world = store.worlds.create('Story')
  const actor = store.characters.create({ name: 'Guide', greeting: 'First', alternateGreetings: ['Second'] })
  store.cast.add(world.id, actor.id)
  const roster = { actors: [actor.id], muted: [] }
  for (const edited of [false, true]) {
    const first = store.start(world.id, roster)
    const anchor = first.leaf!
    const source = store.greetingOptions(first, anchor)!.items[0]!.source
    const next = selectOpening(store, first, anchor, 1)
    assert.equal(next.leaf, anchor)
    assert.deepEqual(
      store.transcript(next).map((m) => contentText(m.content)),
      ['Second'],
    )
    assert.throws(() => store.chooseGreeting(next, 0), { code: 'BRANCHING_DISABLED' })
    assert.throws(() => store.switchTo(next, anchor), { code: 'BRANCHING_DISABLED' })
    const locked = edited
      ? store.edit(next, anchor, 'Manual', false).cursor
      : store.play.append(next, { kind: 'player', text: 'Start' }).cursor
    assert.equal(store.greetingOptions(locked, anchor), null)
    assert.throws(() => store.chooseGreeting(locked, 0, undefined, { anchor, source }), { code: 'INVALID_GREETING' })
    assert.equal(store.history(locked)[0]!.content, edited ? 'Manual' : 'Second')
  }
})

test('Linked personas are scoped, ordered, revision guarded and detached without altering existing chats', (t) => {
  const db = new DatabaseSync(':memory:')
  const store = new ChatStore(db)
  t.after(() => store.close())
  const card = (name: string) => store.characters.create({ name }).id
  const a = card('Guide')
  const b = card('Guide 2')
  const x = card('Default')
  const y = card('Guest')
  const z = card('Alt')
  const world = store.worlds.create('Other').id
  for (const id of [a, b, x, y]) store.cast.add(world, id)
  const bind = (ids: string[]) => store.personas.bind(world, a, x, 0, ids)
  for (const ids of [[z], [x], [y, y], [a]]) assert.throws(() => bind(ids), { code: 'INVALID_PERSONA_BINDING' })
  assert.equal(store.personas.get(world, a).revision, 0)
  bind([y])
  store.personas.bind(1, a, x, 0, [z, y])
  const preview = store.previewGreetings(1, a)
  assert.equal(preview.selectable, true)
  assert.deepEqual(preview.candidates, [z, y])
  const input = { name: 'Together', actors: [a, b], player: x, candidates: [y] }
  assert.throws(() => store.groups.save(world, { ...input, candidates: [z] }), { code: 'INVALID_PERSONA_BINDING' })
  const group = store.groups.save(world, input)
  const open = (id?: string) => store.startGroup(world, group.id, group.revision, undefined, id)
  assert.throws(() => open(z), { code: 'INVALID_PERSONA_BINDING' })
  const first = open(y)
  const second = open()
  const human = (chat: ChatCursor) => store.participants.list(chat).find((m) => m.controller === 'human')?.characterId
  assert.equal(human(first), y)
  assert.equal(human(second), x)
  store.characters.setArchived(y, true)
  assert.equal(human(first), y)
  assert.deepEqual(store.groups.get(world, group.id).candidates, [])
  assert.deepEqual(store.personas.get(1, a).candidates, [z])
  assert.deepEqual(store.personas.get(world, a).candidates, [])
  assert.throws(() => open(), { code: 'GROUP_CONFLICT' })
  assert.throws(() => store.personas.bind(world, a, x, 1), { code: 'PERSONA_BINDING_CONFLICT' })
  store.cast.add(world, z)
  store.personas.bind(world, a, x, 2, [z])
  store.cast.remove(world, z)
  assert.deepEqual(store.personas.get(world, a).candidates, [])
  assert.deepEqual(store.personas.get(1, a).candidates, [z])
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
})
