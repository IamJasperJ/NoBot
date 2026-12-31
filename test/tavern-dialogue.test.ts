import './setup.ts'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { type TestContext, test } from 'node:test'
import { zipSync } from 'fflate'
import { type TavernKind, tavernKinds } from '../shared/tavern-import.ts'
import { parseCard } from '../src/characters/cards.ts'
import { ChatStore } from '../src/chats/store.ts'
import { runImport, selectItems } from '../src/imports/tavern/run.ts'

const json = (value: unknown) => Buffer.from(JSON.stringify(value))
const chat = (...rows: unknown[]) => Buffer.from(rows.map((row) => JSON.stringify(row)).join('\n'))

function fixture(t: TestContext) {
  const db = new DatabaseSync(':memory:')
  const store = new ChatStore(db)
  t.after(() => store.close())
  const card = (name: string) =>
    store.images.exportPng({
      ...parseCard({ name }),
      id: name,
      createdAt: 0,
      updatedAt: 0,
      archivedAt: null,
    })
  function migrate(files: Record<string, Buffer>, kinds: TavernKind[] = [...tavernKinds]) {
    const bytes = Buffer.from(zipSync(files))
    const preview = runImport(db, store, bytes)
    const result = runImport(db, store, bytes, selectItems(preview, kinds))
    return result.items
  }
  return { db, store, card, migrate }
}

test('A backup joins ST avatars, chat persona, world info, swipes, variables and native media without selecting it', (t) => {
  const { store, db, card, migrate } = fixture(t)
  const current = store.start(1, { actors: [], muted: [] })
  const files = {
    'characters/Guide.png': card('Guide'),
    'settings.json': json({ power_user: { personas: { 'user.png': 'Player' } } }),
    'worlds/Map.json': json({ entries: { '0': { uid: 0, key: ['hill'], content: 'On the hill.' } } }),
    'user/images/Guide/rain day.png': card('Scene'),
    'user/files/name.txt': Buffer.from('Archive text'),
    'chats/Guide/story.jsonl': chat(
      {
        chat_metadata: {
          title: 'Walk',
          variables: { coins: 7 },
          persona: 'user.png',
          world_info: 'Map',
          scenario: 'Rain',
        },
      },
      {
        name: 'Player',
        is_user: true,
        mes: '',
        extra: {
          files: [{ name: 'map.txt', url: '/user/files/name.txt' }],
          media: [{ type: 'image', url: '/user/images/Guide/rain%20day.png' }],
        },
      },
      {
        name: 'Old name',
        is_user: false,
        mes: 'Hi',
        swipes: ['Hi', 'Hello'],
        swipe_id: 0,
        extra: { image: '/user/images/Guide/rain%20day.png' },
      },
    ),
  }
  const first = migrate(files)
  assert.ok(
    first.every((item) => item.status === 'imported'),
    JSON.stringify(first),
  )
  assert.equal(store.selectedChatId(1), current.id)
  const saved = store.cursor(first.find((item) => item.kind === 'chats')!.chatId!, 1)
  assert.equal(store.options(saved).scene, 'Rain')
  assert.equal(store.options(saved).title, 'Walk')
  assert.equal(store.variables.values(saved, null).coins, 7)
  assert.equal(store.books.active(1, saved.id).length, 1)
  const [player, assistant] = store.timeline.page(saved)
  assert.ok(player?.speakerId)
  assert.equal(player.images?.length, 1)
  assert.equal(player.files?.[0]?.name, 'map.txt')
  assert.ok(assistant?.speakerId)
  assert.equal(assistant.content, 'Hi')
  assert.equal(assistant.illustrations?.urls[0], player.images?.[0])
  assert.equal(store.alternatives(saved, assistant.id).length, 2)
  assert.ok(migrate(files).every((item) => item.status === 'duplicate'))
  assert.equal(db.prepare('SELECT count(*) n FROM chats').get()?.n, 2)
})

test('Multiple ST group histories share one native group with ordered members and avatar-based speaker identity', (t) => {
  const { store, card, migrate } = fixture(t)
  const rows = chat(
    { chat_metadata: {} },
    { name: 'Visitor', is_user: false, original_avatar: 'B.png', mes: 'Welcome' },
  )
  const result = migrate({
    'characters/A.png': card('A'),
    'characters/B.png': card('B'),
    'groups/12.json': json({
      name: 'Gallery',
      members: ['A.png', 'B.png'],
      disabled_members: ['B.png'],
      chats: ['123', '456'],
      chat_id: '123',
      activation_strategy: 1,
      generation_mode: 2,
    }),
    'group chats/123.jsonl': rows,
    'group chats/456.jsonl': rows,
  })
  assert.ok(
    result.every((item) => item.status === 'imported'),
    JSON.stringify(result),
  )
  const groups = store.groups.list(1, { limit: 10 })
  assert.equal(groups.length, 1)
  assert.equal(groups[0]?.chats, 2)
  for (const item of result.filter((item) => item.kind === 'chats')) {
    const saved = store.cursor(item.chatId!, 1)
    assert.equal(store.groups.current(saved)?.id, groups[0]?.id)
    assert.equal(store.options(saved).mode, 'all')
    assert.equal(store.options(saved).groupGeneration?.cards, 'joinMuted')
    const member = store.participants.list(saved, true).find((p) => p.data.name === 'B')
    assert.equal(member?.muted, true)
    assert.equal(store.timeline.page(saved)[0]?.speakerId, member!.id)
  }
  assert.equal(store.selectedChatId(1), null)
})

test('Untrusted chat references cannot read other archive paths or reuse NoBot image IDs', (t) => {
  const { store, db, migrate } = fixture(t)
  const result = migrate({
    'user/files/note.txt': Buffer.from('Private'),
    'chats/A/bad.jsonl': chat({ is_user: true, mes: 'Hi', nobot_images: [`/api/images/${'a'.repeat(64)}`] }),
    'chats/A/ok.jsonl': chat({
      is_user: true,
      mes: 'Hi',
      extra: {
        files: [{ url: '/user/files/%2e%2e/files/note.txt' }, { url: 'https://invalid.example/user/files/note.txt' }],
      },
    }),
  })
  assert.equal(result.find((item) => item.title === 'bad.jsonl')?.status, 'invalid')
  const good = result.find((item) => item.status === 'imported')!
  assert.ok(good.warnings.length)
  assert.equal(store.timeline.page(store.cursor(good.chatId!, 1))[0]?.files, undefined)
  assert.equal(db.prepare('SELECT count(*) n FROM images').get()?.n, 0)
})

test('Missing and deselected attachments never prevent importing the remaining dialogue or leave text in metadata', (t) => {
  const { store, db, migrate } = fixture(t)
  const result = migrate(
    {
      'chats/A/archive.jsonl': chat(
        { is_user: true, mes: '', extra: { image: '/user/images/missing.png' } },
        { is_user: false, mes: 'Welcome' },
        {
          is_user: true,
          mes: 'Hello',
          extra: { files: [{ name: 'note.txt', text: 'should be omitted' }] },
          swipe_info: [
            { extra: { file: { name: 'note.txt', text: 'should be omitted too' }, image: '/user/images/private.png' } },
          ],
        },
      ),
    },
    ['chats'],
  )
  const saved = result.find((item) => item.status === 'imported')!
  assert.ok(saved.warnings.length)
  assert.deepEqual(
    store.timeline.page(store.cursor(saved.chatId!, 1)).map((row) => row.content),
    ['Welcome', 'Hello'],
  )
  assert.doesNotMatch(
    JSON.stringify(db.prepare('SELECT data FROM message_metadata').all()),
    /should be omitted|private[.]png/,
  )
})

test('ST group metadata and newly added history files reuse the previously imported group', (t) => {
  const { store, card, migrate } = fixture(t)
  const group = { id: 'room', name: 'Room', members: ['A.png', 'B.png'] }
  const files = {
    'characters/A.png': card('Alice'),
    'characters/B.png': card('Bob'),
    'group chats/one.jsonl': chat({ name: 'Alice', is_user: false, mes: 'Start' }),
  }
  const previous = { variables: { n: 1 } }
  const first = migrate({
    ...files,
    'groups/room.json': json({ ...group, chat_id: 'one', chats: ['one'], chat_metadata: previous }),
  })
  const a = store.cursor(first.find((item) => item.kind === 'chats')!.chatId!, 1)
  assert.equal(store.variables.values(a, null).n, 1)
  const second = migrate({
    ...files,
    'groups/room.json': json({
      ...group,
      chat_id: 'two',
      chats: ['one', 'two'],
      past_metadata: { one: previous },
      chat_metadata: previous,
    }),
    'group chats/two.jsonl': chat(
      { chat_metadata: { variables: { n: 2 } } },
      { name: 'Bob', is_user: false, mes: 'End' },
    ),
  })
  assert.equal(second.filter((item) => item.status === 'imported').length, 1)
  const b = store.cursor(second.find((item) => item.status === 'imported')!.chatId!, 1)
  assert.equal(store.variables.values(b, null).n, 2)
  assert.equal(store.groups.current(a)?.id, store.groups.current(b)?.id)
  assert.equal(store.groups.list(1, { limit: 10 })[0]?.chats, 2)
})
