import assert from 'node:assert/strict'
import { test } from 'node:test'
import { contentText, fauxAssistantMessage as say } from '@earendil-works/pi-ai'
import { documentPatch } from '../shared/variables.ts'
import { ChatSession } from '../src/runtime/session.ts'
import { model, setup } from './hook-fixture.ts'

test('Documents are explicit, typed and isolated by world, active preset, plugin and version', (t) => {
  const { store, world, roster } = setup(t)
  const docs = store.variables.documents
  const first = store.start(1, roster)
  const second = store.start(1, roster)
  const other = store.start(world.id, roster)
  const patch = { name: 'hero', value: { items: ['Red', 'Blue'], hp: 70, done: false } }
  for (const scope of ['global', 'world', 'preset'] as const) {
    const { token } = docs.read(first, scope)
    docs.update(first, scope, token, patch)
    assert.throws(() => docs.update(second, scope, token, patch), { code: 'CHAT_REVISION_CONFLICT' })
    assert.deepEqual(docs.read(second, scope).values.hero, patch.value)
    assert.deepEqual(docs.read(other, scope).values.hero, scope === 'global' ? patch.value : undefined)
  }
  const id = store.prompts.create(store.prompts.get('tavern').preset).id
  const changed = store.configure(second, { promptPreset: id })
  assert.deepEqual(docs.read(changed, 'preset').values, {})
  const controller = new AbortController()
  const plugin = docs.plugin('first', controller.signal)
  plugin.update(1, plugin.read(1).token, patch)
  assert.deepEqual(plugin.read(1).values.hero, patch.value)
  assert.deepEqual(plugin.read(world.id).values, {})
  assert.deepEqual(docs.plugin('second', controller.signal).read(1).values, {})
  controller.abort()
  assert.throws(() => plugin.read(1))
  for (const value of [
    JSON.parse('{"__proto__": 2}'),
    Number.POSITIVE_INFINITY,
    'a'.repeat(4001),
    JSON.parse(`${'['.repeat(26)}0${']'.repeat(26)}`),
  ]) {
    assert.equal(documentPatch.safeParse({ name: 'hero', value }).success, false)
  }
})
test('Message documents follow the chosen path, fork independently and disappear on deletion', async (t) => {
  const { store, db, roster } = setup(t)
  const docs = store.variables.documents
  const chat = store.start(1, roster)
  assert.throws(() => docs.read(chat, 'message'))
  const one = store.play.append(chat, { kind: 'player', text: 'first' }).cursor
  const value = { name: 'step', value: 1 }
  docs.update(one, 'message', docs.read(one, 'message').token, value)
  const two = store.play.append(one, { kind: 'player', text: 'second' }).cursor
  assert.deepEqual(docs.read(two, 'message').values, {})
  assert.equal(docs.read(two, 'message', one.leaf!).values.step, 1)
  assert.throws(() => docs.read(one, 'message', two.leaf!), { code: 'MESSAGE_NOT_FOUND' })
  const fork = await store.files.fork(two)
  const copy = store.truncate(fork, fork.leaf!)
  const doc = docs.read(copy, 'message')
  assert.equal(doc.values.step, 1)
  docs.update(copy, 'message', doc.token, { name: 'step', remove: true })
  const previous = store.switchTo(two, one.leaf!).cursor
  assert.equal(docs.read(previous, 'message').values.step, 1)
  store.truncate(previous, previous.leaf!)
  assert.equal(db.prepare('SELECT 1 FROM variable_documents WHERE message_id=?').get(one.leaf!), undefined)
})
test('A prepared prompt resolves nested values without injecting unreferenced data', (t) => {
  const { store, a } = setup(t)
  const { preset } = store.prompts.get('tavern')
  preset.prompts.find((p) => p.identifier === 'main')!.content =
    'Here={{getworldvar::state::list::1}}. HP={{getpath::unit::stats::hp}}. Mine={{getprivatepath::bag::items::0}}.'
  const selected = store.prompts.create(preset)
  let chat = store.start(1, { actors: [a.id], muted: [] }, { promptPreset: selected.id })
  const docs = store.variables.documents
  docs.update(chat, 'world', docs.read(chat, 'world').token, {
    name: 'state',
    value: { list: ['do-not-inject', 'dock'] },
  })
  chat = store.variables.update(chat, { name: 'unit', value: '{"stats":{"hp":42}}', characterId: null })
  chat = store.variables.update(chat, { name: 'bag', value: '{"items":["book"]}', characterId: a.id })
  const text = JSON.stringify(new ChatSession(store, chat).preview(model, { type: 'ask', text: 'Hello' }).messages)
  assert.match(text, /Here=dock. HP=42. Mine=book./)
  assert.doesNotMatch(text, /do-not-inject/)
})

test('Global reads distinguish missing keys from false values across typed and JSON collections', (t) => {
  const { store, roster } = setup(t)
  const chat = store.start(1, roster)
  const docs = store.variables.documents
  const values = {
    hero: { hp: 7, awake: false },
    items: ['map', 'key'],
    encodedHero: '{"hp":12}',
    encodedItems: '["ink","paper"]',
    score: 0,
    flag: false,
    blank: '',
  }
  docs.replace(chat, 'global', docs.read(chat, 'global').token, values)
  const { message } = store.macros(chat)
  for (const role of ['user', 'assistant'] as const) {
    const read = (text: string) => message(text, role)
    assert.equal(
      read('{{getglobalvarkey::hero::hp}}/{{getglobalvarkey::hero::awake}}/{{getglobalvarindex::items::1}}'),
      '7/false/key',
    )
    assert.equal(read('{{getglobalvarkey::encodedHero::hp}}/{{getglobalvarindex::encodedItems::0}}'), '12/ink')
    assert.equal(read('{{hasglobalvar::score}}/{{globalvarexists::blank}}/{{hasglobalvar::absent}}'), 'true/true/false')
    assert.equal(read('{{$score}}/{{$score ?? 5}}/{{$score || 5}}/{{$missing ?? 8}}'), '0/0/5/8')
    assert.equal(read('{{$blank ?? 5}}/{{$blank || 5}}/{{$flag ?? yes}}/{{$flag || yes}}'), '/5/false/yes')
    assert.equal(read('{{if $score == 0}}zero{{else}}other{{/if}}'), 'zero')
    assert.equal(read('{{$hero ?? {{unknown}}}}'), JSON.stringify(values.hero))
    assert.equal(read('{{getglobalvarkey::hero::constructor}}/{{getglobalvarindex::items::4}}'), '/')
  }
})

test('Even writable preset blocks cannot mutate global values or shadow them with branch values', async (t) => {
  const { store, a, mock } = setup(t)
  const { preset } = store.prompts.get('tavern')
  const forbidden = '{{$score++}} {{$score += 2}} {{$absent ??= 5}} {{setglobalvar::score::9}}'
  preset.prompts.find((p) => p.identifier === 'main')!.content =
    `Global={{$score}} Local={{.score}} HP={{getglobalvarkey::hero::hp}} ${forbidden}`
  const saved = store.prompts.create(preset)
  let chat = store.start(1, { actors: [a.id], muted: [] }, { promptPreset: saved.id })
  chat = store.variables.update(chat, { name: 'score', value: '3', characterId: null })
  chat = store.variables.update(chat, { macros: true, tools: false })
  const docs = store.variables.documents
  const before = docs.replace(chat, 'global', docs.read(chat, 'global').token, {
    score: 7,
    hero: { hp: 12, secret: 'never-include' },
  })
  const session = new ChatSession(store, chat)
  const ask = 'User={{$score}}'
  const check = (messages: unknown) => {
    const text = JSON.stringify(messages)
    assert.ok(text.includes(`Global=7 Local=3 HP=12 ${forbidden}`))
    assert.match(text, /User=7/)
    assert.doesNotMatch(text, /never-include/)
  }
  check(session.preview(model, { type: 'ask', text: ask }).messages)
  mock.setResponses([
    (context) => {
      check(context.messages)
      return say('Reply={{$score}} / {{$score = 0}}')
    },
  ])
  assert.equal(contentText((await session.ask(model, ask)).content), 'Reply=7 / {{$score = 0}}')
  assert.deepEqual(docs.read(session.currentChat!, 'global'), before)
  assert.deepEqual(store.variables.read(session.currentChat!).entries, [
    { name: 'score', value: '3', characterId: null },
  ])
})
