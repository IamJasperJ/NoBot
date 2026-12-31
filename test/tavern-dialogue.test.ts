import './setup.ts'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { type TestContext, test } from 'node:test'
import { zipSync } from 'fflate'
import { type TavernKind, tavernKinds } from '../shared/tavern-import.ts'
import { parseCard } from '../src/characters/cards.ts'
import { ChatStore } from '../src/chats/store.ts'
import { DomainError } from '../src/i18n/index.ts'
import { runImport, selectItems } from '../src/imports/tavern/run.ts'
import { exportHistory, readHistory } from '../src/play/exchange.ts'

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

test('The next swipe may still be generating. Preserve completed options and point the next message at the active choice', (t) => {
  const { store, card, migrate } = fixture(t)
  const result = migrate({
    'characters/Guide.png': card('Guide'),
    'chats/Guide/Story.jsonl': chat(
      { chat_metadata: {} },
      { is_user: true, mes: 'Begin' },
      { is_user: false, name: 'Guide', mes: '', swipe_id: 0, swipes: [''], extra: { reasoning: 'No response' } },
      {
        is_user: false,
        name: 'Guide',
        mes: 'Half written',
        swipe_id: 2,
        swipes: ['A', 'B'],
        swipe_info: [{ send_date: 10 }, { send_date: 20 }],
        send_date: 30,
      },
      { is_user: true, mes: 'Continue' },
      {
        is_user: false,
        name: 'Guide',
        mes: '',
        swipe_id: 7,
        swipes: ['One', '', 'Three', ''],
        swipe_info: [{ send_date: 40 }, null, { send_date: 50 }],
      },
      { is_user: true, mes: 'Done' },
    ),
  })
  const item = result.find((r) => r.kind === 'chats')!
  assert.equal(item.status, 'imported')
  assert.match(item.warnings.join(), /跳过空消息.*1/)
  assert.match(item.warnings.join(), /已恢复备选选择.*2/)
  const c = store.cursor(item.chatId!, 1)
  const page = store.timeline.page(c)
  assert.deepEqual(
    page.map((m) => m.content),
    ['Begin', 'Half written', 'Continue', 'Three', 'Done'],
  )
  assert.deepEqual(
    store.alternatives(c, page[1]!.id).map((v) => [v.preview, v.createdAt, v.hasContinuation]),
    [
      ['A', 10, false],
      ['B', 20, false],
      ['Half written', 30, true],
    ],
  )
  assert.deepEqual(
    store.alternatives(c, page[3]!.id).map((v) => [v.preview, v.createdAt, v.hasContinuation]),
    [
      ['One', 40, false],
      ['Three', 50, true],
    ],
  )
})

test('Empty and system-only chat files are reported without creating a chat. Invalid roles remain errors', (t) => {
  const { store, migrate } = fixture(t)
  const files = {
    'group chats/notice.jsonl': chat(
      { chat_metadata: { variables: { ignored: 1 } } },
      { is_user: false, name: 'SillyTavern System', is_system: true, mes: 'Notice' },
    ),
    'chats/A/blank.jsonl': chat({ is_user: false, mes: '  ' }),
    'chats/A/missing.jsonl': chat({ is_user: false, mes: '', extra: { model: 'Example' } }),
    'chats/A/empty.jsonl': Buffer.from(''),
    'chats/A/invalid.jsonl': chat({ is_user: true, role: 'assistant', mes: 'Bad data' }),
    'chats/A/ok.jsonl': chat({ is_user: true, mes: 'Hello' }),
  }
  const report = migrate(files)
  assert.equal(report.filter((item) => item.status === 'skipped').length, 4)
  assert.equal(report.filter((item) => item.status === 'invalid').length, 1)
  assert.equal(report.filter((item) => item.status === 'imported').length, 1)
  assert.equal(store.timeline.list(1).length, 1)
})

test('An orphaned group file can recover exactly one speaker from the source avatar without assigning a group by guesswork', (t) => {
  const { store, card, migrate } = fixture(t)
  const files = {
    'characters/A.png': card('Alice'),
    'characters/B.png': card('Bob'),
    'group chats/orphan.jsonl': chat({ name: 'Guest', is_user: false, original_avatar: 'B.png', mes: 'Welcome' }),
    'group chats/unknown.jsonl': chat({ name: 'Alice', is_user: false, mes: 'No avatar' }),
    'group chats/ambiguous.jsonl': chat(
      { name: 'A', is_user: false, original_avatar: 'A.png', mes: 'Hey' },
      { name: 'B', is_user: false, original_avatar: 'B.png', mes: 'Hi' },
    ),
  }
  const report = migrate(files)
  const members = (title: string) =>
    store.participants.summary(store.cursor(report.find((item) => item.title === title)!.chatId!, 1))
  assert.equal(members('orphan').length, 1)
  assert.equal(members('orphan')[0]?.data.name, 'Bob')
  assert.equal(members('unknown').length, 0)
  assert.equal(members('ambiguous').length, 0)
  assert.equal(store.groups.list(1, { limit: 10 }).length, 0)
})

test('An image-only swipe keeps its own slot. Hidden group gallery records do not enter the model context', (t) => {
  const { store, card, migrate } = fixture(t)
  const image = '/user/images/Picture.png'
  const report = migrate({
    'user/images/Picture.png': card('Picture'),
    'group chats/Images.jsonl': chat(
      { is_user: false, mes: '', name: 'SillyTavern System', is_system: true, extra: { image } },
      {
        is_user: false,
        mes: '',
        name: 'Guest',
        swipes: ['No picture', '', ''],
        swipe_id: 2,
        swipe_info: [null, null, { extra: { image } }],
      },
      { is_user: true, mes: 'After' },
    ),
  })
  const saved = report.find((r) => r.kind === 'chats')!
  const c = store.cursor(saved.chatId!, 1)
  const page = store.timeline.page(c)
  assert.equal(page.length, 3)
  for (const row of page.slice(0, 2)) {
    assert.equal(row.content, '')
    assert.equal(row.excluded, true)
    assert.equal(row.illustrations?.urls.length, 1)
  }
  assert.equal(store.alternatives(c, page[1]!.id).length, 2)
  assert.equal(store.transcript(c).length, 1)
})

test('A native JSONL round trip retains scoped gallery refs on empty media messages and hidden swipes', async (t) => {
  const { store, card, migrate } = fixture(t)
  const image = '/user/images/photo.png'
  const photos = { media: [{ url: image, type: 'image' }] }
  const mediaRow = { name: 'A', is_user: false, mes: '', is_system: true, extra: photos }
  const result = migrate({
    'user/images/photo.png': card('Image'),
    'chats/A/photo.jsonl': chat(
      mediaRow,
      { ...mediaRow, swipes: ['Caption', ''], swipe_id: 1, swipe_info: [{ extra: photos }, { extra: photos }] },
      { is_user: true, mes: 'Next' },
    ),
  })
  const initial = store.cursor(result.find((r) => r.kind === 'chats')!.chatId!, 1)
  const original = store.timeline.page(initial)
  const full = await new Response(exportHistory(store, initial, 'jsonl', true, true)).text()
  const rows = readHistory(full)
  assert.equal(rows.length, 3)
  assert.deepEqual(rows[0]?.gallery, original[0]?.illustrations)
  assert.equal(rows[1]?.swipes?.selected, 1)
  for (const choice of rows[1]!.swipes!.items) assert.deepEqual(choice.gallery, original[1]?.illustrations)
  const clone = store.start(1, { actors: [], muted: [] }, {}, undefined, rows)
  assert.deepEqual(
    store.timeline.page(clone).map((m) => m.illustrations),
    original.map((m) => m.illustrations),
  )
  assert.doesNotMatch(await new Response(exportHistory(store, initial, 'jsonl', true)).text(), /nobot_gallery/)
  assert.doesNotMatch(await new Response(exportHistory(store, initial, 'text', false, true)).text(), /api\/images/)
  const outside = fixture(t)
  assert.throws(() => outside.store.start(1, { actors: [], muted: [] }, {}, undefined, rows), {
    code: 'CHAT_IMAGE_NOT_FOUND',
  })
  const replay = migrate({ 'chats/A/unsafe.jsonl': Buffer.from(full) })
  assert.equal(replay[0]?.status, 'invalid')
})

test('Tavern ZIP streams large JSONL rows independently from the standalone HTTP text limit', (t) => {
  const { store, migrate } = fixture(t)
  const line = JSON.stringify({ is_user: false, mes: 'Story', title: 'x'.repeat(65536) })
  const source = Buffer.from(`${line}\n`.repeat(156))
  assert.ok(source.length > 10_000_000)
  const [row] = migrate({ 'chats/A/long.jsonl': source })
  assert.equal(row?.status, 'imported')
  assert.equal(store.timeline.page(store.cursor(row.chatId!), undefined, 200).length, 156)
})

test('A cancelled insertion rolls back the whole chat even while writing a single large swipe collection', (t) => {
  const { store, db } = fixture(t)
  const bytes = Buffer.from(
    zipSync({
      'characters/Guide.json': json({ name: 'Guide' }),
      'chats/Guide/long.jsonl': chat({
        is_user: false,
        mes: 'Start',
        swipes: Array.from({ length: 600 }, (_, index) => String(index)),
        swipe_id: 0,
      }),
    }),
  )
  const plan = selectItems(runImport(db, store, bytes), tavernKinds)
  let duringWrite = 0
  const length = db.prepare('SELECT count(*) n FROM messages')
  assert.throws(
    () =>
      runImport(db, store, bytes, plan, () => {
        duringWrite = Number(length.get()?.n)
        if (duringWrite) throw new DomainError('REQUEST_CANCELLED')
      }),
    { code: 'REQUEST_CANCELLED' },
  )
  assert.ok(duringWrite > 0 && duringWrite < 600)
  assert.equal(length.get()?.n, 0)
  assert.equal(store.characters.list().length, 0)
  assert.equal(store.timeline.list(1).length, 0)
})
