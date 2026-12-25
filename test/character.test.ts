import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { type TestContext, test } from 'node:test'
import { fauxAssistantMessage } from '@earendil-works/pi-ai'
import { exportCard, parseCard } from '../src/characters/cards.ts'
import { parseCharacter } from '../src/characters/character.ts'
import { ChatStore } from '../src/chats/store.ts'

function library(t: TestContext) {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  t.after(() => store.close())
  return store.characters
}

test('People and AI share character cards without storing control or world membership on the card', () => {
  const data = parseCharacter({ name: ' Alice ', tags: [' 摄影 ', '摄影', ''] })
  assert.equal(data.name, 'Alice')
  assert.deepEqual(data.tags, ['摄影'])
  assert.deepEqual(data.alternateGreetings, [])
  assert.equal(data.avatar, null)
  assert.equal(data.greeting, '')
  for (const input of [
    { name: ' ' },
    { name: 'A\nB' },
    { name: 'A', tags: [1] },
    { name: 'A', extensions: null },
    { name: 'A', controller: 'ai' },
    { name: 'A', worldId: 2 },
  ])
    assert.throws(() => parseCharacter(input))
})

test('Partial updates preserve greetings, example dialogue, and extensions', (t) => {
  const cards = library(t)
  const card = cards.create({
    name: 'Alice',
    avatar: 'alice.png',
    personality: '温柔',
    greeting: '你好，{{user}}。',
    alternateGreetings: ['早安。', '晚安。'],
    exampleDialogue: '{{user}}: Hi\n{{char}}: Hello',
    extensions: { custom: { colors: ['red'] } },
  })
  const edited = cards.update(card.id, { name: 'Alice Chen', avatar: null })
  assert.ok(edited.updatedAt > card.updatedAt)
  assert.deepEqual(edited, { ...card, name: 'Alice Chen', avatar: null, updatedAt: edited.updatedAt })
  assert.throws(() => cards.update(card.id, { name: '' }))
  assert.deepEqual(cards.get(card.id), edited)
  assert.deepEqual(cards.list(), [{ id: card.id, name: 'Alice Chen', avatar: null }])
})

test('Archiving and restoring characters preserves distinct IDs for duplicate names', (t) => {
  const cards = library(t)
  const first = cards.create({ name: 'Alice' })
  const second = cards.create({ name: 'Alice' })
  assert.notEqual(first.id, second.id)
  assert.equal(cards.catalog({ q: 'Alice' }).length, 2)
  cards.setArchived(first.id, true)
  assert.equal(cards.list()[0]?.id, second.id)
  assert.equal(cards.list(true)[0]?.id, first.id)
  cards.setArchived(first.id, false)
  assert.deepEqual(cards.list(true), [])
  assert.equal(cards.get(first.id).archivedAt, null)
})

test('Character names allow spaces and character IDs remain immutable', (t) => {
  const cards = library(t)
  const { id } = cards.create({ name: 'Alice Chen' })
  cards.update(id, { description: '一名 摄影师' })
  assert.equal(cards.get(id).description, '一名 摄影师')
  assert.throws(() => cards.update(id, JSON.parse('{"id":"42"}')), { code: 'UNKNOWN_CHARACTER_FIELD' })
  assert.equal(cards.get(id).id, id)
})

test('Characters and selected replies survive a database restart', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'nobot-character-'))
  const path = join(dir, 'nobot.sqlite')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const first = new ChatStore(new DatabaseSync(path))
  const alice = first.characters.create({ name: 'Alice' })
  const initial = first.saveRound(
    undefined,
    { role: 'user', content: '去哪？', timestamp: 1 },
    [{ steps: [fauxAssistantMessage('东京')] }],
    1,
  )
  const paris = fauxAssistantMessage('巴黎')
  const alternative = first.saveRound(
    initial,
    undefined,
    [{ steps: [paris] }],
    1,
    undefined,
    first.questionFor(initial, initial.leaf!),
  )
  first.close()
  const reopened = new ChatStore(new DatabaseSync(path))
  try {
    const active = reopened.resume()!
    assert.equal(active.cursor.leaf, alternative.leaf)
    assert.deepEqual(active.messages, [{ role: 'user', content: '去哪？', timestamp: 1 }, paris])
    assert.equal(reopened.branches(active.cursor).length, 2)
    assert.deepEqual(reopened.characters.get(alice.id), alice)
  } finally {
    reopened.close()
  }
})
test('V2 export fills required lorebook fields and preserves talkativeness until edited', (t) => {
  const cards = library(t)
  const minimal = exportCard(parseCharacter({ name: '小风' }))
  assert.equal(Object.hasOwn(minimal.data, 'character_book'), false)
  assert.deepEqual(minimal.data.extensions, {})
  for (const talkativeness of [0.5, '0.3', 0]) {
    const data = { ...minimal.data, extensions: { talkativeness } }
    const card = cards.create(parseCard({ ...minimal, data }))
    assert.deepEqual(exportCard(card).data, data)
    const edited = cards.update(card.id, { talkativeness: 0.7, characterBook: { entries: [{ content: '规则' }] } })
    const exported = exportCard(edited).data
    assert.equal(exported.extensions.talkativeness, 0.7)
    assert.deepEqual(exported.character_book, {
      extensions: {},
      entries: [{ content: '规则', keys: [], enabled: true, insertion_order: 100, extensions: {} }],
    })
    assert.equal(cards.update(card.id, { characterBook: null }).characterBook, null)
  }
})
