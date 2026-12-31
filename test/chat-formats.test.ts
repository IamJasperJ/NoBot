import './setup.ts'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { ChatStore } from '../src/chats/store.ts'
import { readChatFile, readConversations } from '../src/play/exchange.ts'

test('CAI histories are validated as one batch but have independent paths and local speakers', async (t) => {
  const db = new DatabaseSync(':memory:')
  const store = new ChatStore(db)
  t.after(() => store.close())
  const actor = store.characters.create({ name: 'Guide' })
  const player = store.characters.create({ name: 'Player' })
  const open = (texts: unknown[]) =>
    store.files.create(1, {
      options: { title: 'Archive' },
      roster: { actors: [actor.id], muted: [], player: player.id },
      history: JSON.stringify({
        histories: {
          histories: texts.map((text) => ({
            msgs: [
              { src: { is_human: true }, text: 'Hello' },
              { src: { is_human: false }, text },
            ],
          })),
        },
      }),
    })
  await assert.rejects(open(['A', null]), { code: 'INVALID_CHAT_FORMAT' })
  assert.equal(store.timeline.list(1).length, 0)
  const chat = await open(['A', 'B'])
  assert.equal(chat.importReport?.sessions, 2)
  assert.equal(store.selectedChatId(1), chat.id)
  assert.deepEqual(
    store.timeline
      .list(1)
      .map((row) => row.title)
      .sort(),
    ['Archive #1', 'Archive #2'],
  )
  assert.deepEqual(
    db
      .prepare('select speaker_name,content from messages order by id')
      .all()
      .map((row) => [row.speaker_name, row.content]),
    [
      ['Player', 'Hello'],
      ['Guide', 'A'],
      ['Player', 'Hello'],
      ['Guide', 'B'],
    ],
  )
  await assert.rejects(open(Array(33).fill('C')), { code: 'CHAT_IMPORT_BATCH_LIMIT' })
  assert.equal(store.timeline.list(1).length, 2)
})

test('Foreign formats reject ambiguity, retain dates and never import instructions from settings', () => {
  const decode = (value: unknown) => readChatFile(JSON.stringify(value, null, 2))
  assert.throws(() => decode({ messages: [], data_visible: [] }), { code: 'INVALID_CHAT_FORMAT' })
  assert.throws(() => decode({ type: 'risuChat', data: { message: [{ role: 'tool', data: 'bad' }] } }))
  assert.throws(() => decode({ data_visible: [['ok', false]] }))
  assert.throws(() => readConversations(JSON.stringify({ data_visible: Array(25001).fill(['a', 'b']) }), true), {
    code: 'CHAT_IMPORT_TOO_LARGE',
  })
  const chat = decode({
    type: 'risuChat',
    data: { message: [{ role: 'char', data: 'ok', time: '123', name: 'Jane' }] },
    chat_metadata: { variables: { foo: 1 } },
  })
  assert.deepEqual(chat.state, {})
  assert.equal(chat.messages[0]?.timestamp, 123)
  assert.equal(chat.messages[0]?.name, 'Jane')
  const first = decode({ is_user: false, mes: { message: 'B' }, swipes: [{ message: 'A' }, { message: 'B' }] })
  assert.equal(first.messages[0]?.swipes?.selected, 1)
})
