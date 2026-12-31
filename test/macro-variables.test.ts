import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { fauxAssistantMessage as say } from '@earendil-works/pi-ai'
import { ChatStore } from '../src/chats/store.ts'
import { expandTemplate } from '../src/macros/engine.ts'
import { ChatSession } from '../src/runtime/session.ts'
import { isSharedRead, resolveShorthand } from '../src/variables/macros.ts'
import { VariableTurn } from '../src/variables/runtime.ts'
import { model, setup } from './hook-fixture.ts'

function speaker(macros = true) {
  const turn = new VariableTurn({
    macros,
    tools: false,
    entries: [
      { characterId: null, name: 'zero', value: '0' },
      { characterId: null, name: 'blank', value: '' },
    ],
  })
  return turn.speaker(null)
}

test('Local variable reads distinguish absent, blank, deleted and zero, respecting private and global boundaries', () => {
  const variables = speaker()
  const parse = (text: string) => expandTemplate(text, {}, undefined, undefined, { variables, block: 'test' })
  assert.equal(parse('{{hasvar::blank}}/{{varexists::missing}}/{{getvar::zero}}'), 'true/false/0')
  assert.equal(parse('{{deletevar::zero}}{{getvar::zero}}{{hasvar::zero}}'), 'false')
  assert.equal(parse('{{setvar::zero::3}}{{addvar::zero::2}}{{incvar::zero}}/{{decvar::zero}}'), '6/5')
  assert.equal(parse('{{setvar::word::north}}{{addvar::word::west}}{{getvar::word}}'), 'northwest')
  assert.equal(parse('{{flushvar::word}}{{getvar::word}}{{hasvar::word}}'), 'false')
  assert.equal(parse('{{getglobalvar::zero}}'), '{{getglobalvar::zero}}')
  assert.equal(isSharedRead('getprivate'), false)
  assert.equal(isSharedRead('getvarindex'), true)
  variables.accept([{ id: 'test' }], [])
  assert.deepEqual(variables.writes, [
    { characterId: null, name: 'zero', value: '5' },
    { characterId: null, name: 'word', value: null },
  ])
})

test('Shorthand operators are case sensitive, lazy, bounded to the local scope and guarded on writes', () => {
  const variables = speaker()
  const render = (s: string) =>
    resolveShorthand(s, variables.resolve, 'main', true, (rhs) => {
      assert.notEqual(rhs, 'unreachable')
      return rhs
    })
  assert.equal(render('.zero ?? unreachable'), '0')
  assert.equal(render('.zero || default'), 'default')
  assert.equal(render('.blank ?? unreachable'), '')
  assert.equal(render('.foo ??= 3'), '3')
  assert.equal(render('.foo ??= unreachable'), '3')
  assert.equal(render('.Foo = 1'), '')
  assert.equal(render('.foo++'), '4')
  assert.equal(render('.foo += 4'), '')
  assert.equal(render('.foo -= 2'), '')
  assert.equal(render('.foo--'), '5')
  assert.equal(render('.foo'), '5')
  assert.equal(render('.Foo'), '1')
  assert.equal(render('.foo == 05'), 'false')
  assert.equal(render('.foo != 6'), 'true')
  assert.equal(render('.foo > hi'), 'false')
  assert.equal(render('.foo <= 5'), 'true')
  assert.equal(render('.zero ||= 7'), '7')
  assert.equal(render('.zero ||= unreachable'), '7')
  assert.equal(render('.天气 = 晴'), '')
  assert.equal(render('.天气'), '晴')
  assert.equal(render('$foo'), undefined)
  assert.equal(
    resolveShorthand('.Foo = unreachable', variables.resolve, 'main', false, () => assert.fail()),
    undefined,
  )
  assert.equal(
    resolveShorthand('.Foo++', variables.resolve, undefined, true, () => assert.fail()),
    undefined,
  )
  assert.equal(
    resolveShorthand('.Foo++', speaker(false).resolve, 'main', true, () => assert.fail()),
    undefined,
  )
})

test('Object keys and array indexes remain in bounded JSON values and never address prototypes', () => {
  const variables = speaker()
  const parse = (text: string) => expandTemplate(text, {}, undefined, undefined, { variables, block: 'main' })
  assert.equal(parse('{{setvarkey::bag::a::red}}{{getvarindex::bag::a}}'), 'red')
  assert.equal(parse('{{setvarindex::items::0::a}}{{addvar::items::b}}{{getvarkey::items::1}}'), 'b')
  assert.equal(parse('{{getvar::items}}'), '["a","b"]')
  assert.equal(parse('{{setvar::route::[]}}{{incvar::route}}/{{decvar::route}}'), '[1]/[1,-1]')
  assert.equal(parse('{{if false}}{{incvar::route}}{{/if}}{{getvar::route}}'), '[1,-1]')
  assert.equal(parse('{{getvarkey::bag::toString}}'), '')
  for (const key of ['__proto__', 'constructor', 'prototype', '4294967294', '-1']) {
    assert.throws(() => variables.resolve('setvarkey', ['items', key, 'x'], 'main', true), { code: 'INVALID_VARIABLE' })
  }
  assert.throws(() => parse('{{setvarkey::bag::__proto__::x}}'), { code: 'INVALID_VARIABLE' })
  assert.throws(() => parse('{{setvarkey::zero::key::x}}'), { code: 'INVALID_VARIABLE' })
  assert.equal(parse('{{getvar::items}}'), '["a","b"]')
})

test('Required preset writes are visible to following blocks, optional writes wait for selection and previews are read-only', async (t) => {
  const { store, mock, a } = setup(t)
  const { preset } = store.prompts.get('tavern')
  preset.prompts.find((p) => p.identifier === 'main')!.content = '{{.points=2}}{{.points++}}'
  preset.prompts.find((p) => p.identifier === 'enhanceDefinitions')!.content = '{{.points=900}}Omit me'
  preset.order.find((p) => p.identifier === 'enhanceDefinitions')!.enabled = true
  preset.prompts.find((p) => p.identifier === 'jailbreak')!.content =
    '{{if .points >= 3}}KEEP={{.points}}{{else}}BAD{{/if}}'
  preset.order.find((p) => p.identifier === 'jailbreak')!.enabled = true
  const promptPreset = store.prompts.create(preset).id
  let chat = store.start(1, { actors: [a.id], muted: [] }, { promptPreset })
  chat = store.variables.update(chat, { macros: true, tools: false })
  store.hooks.use('blocks', ({ blocks }) => [
    { index: blocks.findIndex((b) => b.id === 'enhanceDefinitions'), omit: true },
  ])
  const session = new ChatSession(store, chat)
  const preview = session.preview(model, { type: 'ask', text: 'Hello' })
  assert.match(JSON.stringify(preview.messages), /KEEP=3/)
  assert.doesNotMatch(JSON.stringify(preview.messages), /900|BAD|Omit me/)
  assert.deepEqual(store.variables.read(chat).entries, [])
  mock.setResponses([say('ok')])
  await session.ask(model, 'Hello')
  assert.deepEqual(store.variables.read(session.currentChat!).entries, [
    { characterId: null, name: 'points', value: '3' },
  ])
})

test('A cached branch snapshot rejects mutation, transactional rows, another branch and stale connections', (t) => {
  const path = mkdtempSync(join(tmpdir(), 'nobot-variable-cache-'))
  const file = join(path, 'chat.sqlite')
  const store = new ChatStore(new DatabaseSync(file))
  const other = new ChatStore(new DatabaseSync(file))
  t.after(() => {
    other.close()
    store.close()
    rmSync(path, { recursive: true, force: true })
  })
  const chat = store.start(1, { actors: [], muted: [] })
  const set = (value: string) => ({ characterId: null, name: 'x', value })
  const original = store.variables.update(chat, set('before'))
  const get = () => store.variables.read(original)
  const snapshot = get()
  assert.equal(get(), snapshot)
  assert.ok(Object.isFrozen(snapshot) && Object.isFrozen(snapshot.entries) && Object.isFrozen(snapshot.entries[0]))
  assert.throws(
    () =>
      store.transaction(() => {
        store.variables.update(original, set('rollback'))
        assert.equal(get().entries[0]?.value, 'rollback')
        throw new Error('rollback')
      }),
    /rollback/,
  )
  assert.equal(get().entries[0]?.value, 'before')
  other.variables.update(original, set('after'))
  assert.equal(get().entries[0]?.value, 'after')
  const branch = store.play.append(store.cursor(original.id, 1), { kind: 'player', text: 'hi' }).cursor
  const changed = store.variables.update(branch, set('current'))
  assert.equal(store.variables.read(changed).entries[0]?.value, 'current')
  assert.equal(get().entries[0]?.value, 'after')
})
