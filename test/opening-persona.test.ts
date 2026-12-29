import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { ChatStore } from '../src/chats/store.ts'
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
