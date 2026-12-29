import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { type TestContext, test } from 'node:test'
import { crc32 } from 'node:zlib'
import { externalFilter } from '../shared/lorebook.ts'
import { type ChatCursor, ChatStore } from '../src/chats/store.ts'
import { decodeBook } from '../src/lore/book-format.ts'
import { ChatSession } from '../src/runtime/session.ts'
import { createWorkspace } from '../src/server/workspace.ts'

const novel = {
  lorebookVersion: 2,
  entries: [
    { displayName: 'Pier', keys: ['boat'], text: 'Blue coast', enabled: true, contextConfig: { budgetPriority: 315 } },
  ],
}
function naiPng(data: unknown) {
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64',
  )
  const chunk = Buffer.from(`tEXtnaidata\0${Buffer.from(JSON.stringify(data)).toString('base64')}`)
  const length = Buffer.alloc(4)
  const crc = Buffer.alloc(4)
  length.writeUInt32BE(chunk.length - 4)
  crc.writeUInt32BE(crc32(chunk))
  return Buffer.concat([png.subarray(0, -12), length, chunk, crc, png.subarray(-12)])
}
function setup(t: TestContext) {
  const service = createWorkspace(new ChatStore(new DatabaseSync(':memory:')))
  t.after(() => service.close())
  const { store, app } = service
  const api = (path: string, body?: unknown, method = 'POST') =>
    app.request(`http://localhost/api/worlds/${path}`, {
      method,
      headers: { 'content-type': 'application/json', 'x-nobot': '1' },
      body: Buffer.isBuffer(body) ? new Uint8Array(body) : JSON.stringify(body),
    })
  function view(chat: ChatCursor, actor: string) {
    const session = new ChatSession(store, chat)
    const target = session.participants.find((v) => v.characterId === actor)!.id
    return session
      .preview('compatible/test', { type: 'ask', text: 'go', target })
      .messages.map((v) => v.content)
      .join('\n')
  }
  return { store, api, view }
}

test('NovelAI JSON and PNG, Agnai Memory, and Risu books enter the same validated pipeline', async (t) => {
  const { api } = setup(t)
  const parsed = await api('1/books/read', naiPng(novel))
  assert.equal(parsed.status, 200)
  const png = decodeBook(await parsed.json())
  assert.deepEqual(png, decodeBook(novel))
  assert.partialDeepStrictEqual(png.entries[0]!.entry, {
    title: 'Pier',
    content: 'Blue coast',
    keys: ['boat'],
    priority: 315,
    enabled: true,
    position: 'before',
  })
  const agnai = decodeBook({
    kind: 'memory',
    entries: [{ keywords: ['hill'], name: 'High', entry: 'Snow', weight: 117, enabled: false }],
  })
  assert.partialDeepStrictEqual(agnai.entries[0]!.entry, {
    title: 'High',
    content: 'Snow',
    priority: 117,
    keys: ['hill'],
    enabled: false,
  })
  const risu = decodeBook({
    type: 'risu',
    data: [
      {
        key: ' one, two ',
        secondkey: 'gold, silver',
        comment: 'R',
        selective: true,
        content: 'Treasure',
        activationPercent: 0,
        insertorder: 421,
      },
    ],
  })
  assert.partialDeepStrictEqual(risu.entries[0]!.entry, {
    title: 'R',
    keys: ['one', 'two'],
    secondary: ['gold', 'silver'],
    priority: 421,
    probability: 0,
  })
  assert.equal((await api('1/books/read', Buffer.from('broken'))).status, 400)
})

test('PNG imports retain the standalone V3 declaration and its explicit regex mode', async (t) => {
  const { api } = setup(t)
  const data = {
    entries: [
      { keys: ['rain.+snow'], content: 'Storm', use_regex: true, extensions: { display_index: 0, selectiveLogic: 0 } },
    ],
  }
  const file = { spec: 'lorebook_v3', data }
  const result = await api('1/books/read', naiPng(file))
  assert.equal(result.status, 200)
  const source = await result.json()
  assert.deepEqual(source, file)
  assert.equal(decodeBook(source).entries[0]?.entry.useRegex, true)
  assert.equal(decodeBook(data).entries[0]?.entry.useRegex, undefined)
})

test('Mapping filters rejects unknown restrictions and unmapped exclusions and reports each skipped item', () => {
  const raw = {
    entries: [
      { content: 'ok', characterFilter: [{ type: 'character', name: 'target', state: 'required' }] },
      { content: 'exclude', characterFilter: [{ type: 'tag', name: 'restricted', state: 'excluded' }] },
      { content: 'skip', extensions: { character_filter: [{ type: 'unknown', name: 'foreign' }] } },
      { content: '   ' },
      { content: 'bad regex', keys: ['['], use_regex: true },
      { content: 'invalid', position: 900 },
    ],
  }
  const result = decodeBook(raw, [{ type: 'character', source: 'target', target: 'A' }])
  assert.equal(result.entries.length, 1)
  assert.deepEqual(
    result.issues?.map(({ index, reason }) => [index, reason]),
    [
      [1, 'unmapped'],
      [2, 'unsupported'],
      [3, 'empty'],
      [4, 'regex'],
      [5, 'invalid'],
    ],
  )
  assert.deepEqual(externalFilter({ characterFilter: { names: ['A'], tags: ['Town'] } }), [
    { type: 'character', name: 'A', state: 'oneOf' },
    { type: 'tag', name: 'Town', state: 'required' },
  ])
  assert.equal(
    decodeBook({ entries: [{ content: 'private' }], extensions: { characterFilter: { names: ['A'] } } }).skipped,
    1,
  )
})

test('Selected speaker, persona and tags must satisfy one-of, required and excluded groups before recursion', async (t) => {
  const { store, api, view } = setup(t)
  const actor = store.characters.create({ name: 'Reader', tags: ['River'] })
  const peer = store.characters.create({ name: 'Other', tags: ['River'] })
  const player = store.characters.create({ name: 'P' })
  const raw = {
    entries: [
      {
        constant: true,
        content: 'HIDDEN_BELL',
        characterFilter: [
          { type: 'character', name: 'Owner', state: 'oneOf' },
          { type: 'tag', name: 'T', state: 'oneOf' },
          { type: 'persona', name: 'Viewer', state: 'required' },
          { type: 'character', name: 'No', state: 'excluded' },
        ],
      },
      { content: 'SECRET_RESULT', keys: ['HIDDEN_BELL'] },
    ],
  }
  const bindings = [
    { type: 'character', source: 'Owner', target: actor.id },
    { type: 'tag', source: 'T', target: 'River' },
    { type: 'persona', source: 'Viewer', target: player.id },
    { type: 'character', source: 'No', target: peer.id },
  ]
  const save = await api('1/books', { name: 'My book', book: raw, bindings })
  assert.equal(save.status, 201)
  const { id } = (await save.json()) as { id: string }
  const roster = { actors: [actor.id, peer.id], muted: [] }
  const chat = store.start(1, { ...roster, player: player.id })
  const guest = store.start(1, { ...roster, player: null })
  store.books.link(1, id, 1, chat.id, true)
  store.books.link(1, id, 2, guest.id, true)
  assert.match(view(chat, actor.id), /HIDDEN_BELL/)
  assert.match(view(chat, actor.id), /SECRET_RESULT/)
  assert.doesNotMatch(view(chat, peer.id), /SECRET_RESULT|HIDDEN_BELL/)
  assert.doesNotMatch(view(guest, actor.id), /SECRET_RESULT|HIDDEN_BELL/)
  assert.equal(store.books.export(1, id).skipped, 1)
  const world = store.worlds.create('Island')
  store.cast.add(world.id, actor.id)
  assert.equal((await api(`${world.id}/books`, { name: 'No', book: raw, bindings })).status, 400)
  assert.equal(store.books.list(world.id).length, 0)
})

test('Embedded mappings are scoped to the world and actor, preserve the card and reject stale revisions', async (t) => {
  const { store, api, view } = setup(t)
  const actor = store.characters.create({
    name: 'Author',
    characterBook: {
      entries: [{ content: 'EMBEDDED_VALUE', constant: true, extensions: { character_filter: { names: ['owner'] } } }],
    },
  })
  const world = store.worlds.create('Other')
  store.cast.add(world.id, actor.id)
  const roster = { actors: [actor.id], muted: [] }
  const home = store.start(1, roster)
  const other = store.start(world.id, roster)
  const path = `1/books/cards/${actor.id}/filters`
  assert.doesNotMatch(view(home, actor.id), /EMBEDDED_VALUE/)
  const bind = { revision: 0, bindings: [{ type: 'character', source: 'owner', target: actor.id }] }
  assert.equal((await api(path, bind, 'PUT')).status, 200)
  assert.equal((await api(path, bind, 'PUT')).status, 409)
  assert.match(view(home, actor.id), /EMBEDDED_VALUE/)
  assert.doesNotMatch(view(other, actor.id), /EMBEDDED_VALUE/)
  assert.deepEqual(store.characters.get(actor.id), actor)
  assert.equal((await api(path, { revision: 1, bindings: [] }, 'PUT')).status, 200)
  assert.doesNotMatch(view(home, actor.id), /EMBEDDED_VALUE/)
})

test('Quick entry toggling edits just the selected overlay and cannot reuse stale revisions', async (t) => {
  const { store, api } = setup(t)
  const { id } = store.books.create(1, { name: 'Book' }, { entries: [{ constant: true, content: 'Shared' }] })
  const row = store.books.page(1, id, '', 0, 1).entries[0]!
  const chat = store.start(1, { actors: [], muted: [] })
  store.books.link(1, id, 1, chat.id, true)
  const path = `1/books/${id}/entries/${row.id}?chat=${chat.id}`
  assert.equal((await api(path, { revision: 2, enabled: false }, 'PATCH')).status, 200)
  assert.equal(store.books.entry(1, id, row.id, chat.id).entry.enabled, false)
  assert.equal(store.books.entry(1, id, row.id).entry.enabled, true)
  assert.equal((await api(path, { revision: 2, enabled: true }, 'PATCH')).status, 409)
})

test('Embedded World Info keeps per-key matching, long content and large cooldowns without changing the source', (t) => {
  const { store, view } = setup(t)
  const row = {
    keys: ['river', '/ocean/i'],
    use_regex: true,
    selective: true,
    secondary_keys: ['blue'],
    content: 'An island appears',
    extensions: { display_index: 1, selectiveLogic: 0, cooldown: 999999 },
  }
  const long = { ...row, keys: ['wind'], content: 'x'.repeat(24225) }
  const book = { entries: [row, long, { ...row, content: '' }] }
  const decoded = decodeBook(book)
  assert.equal(decoded.entries.length, 2)
  assert.equal(decoded.issues?.[0]?.reason, 'empty')
  assert.equal(decoded.entries[1]?.entry.content, long.content)
  assert.equal(decoded.entries[0]?.entry.cooldown, 999999)
  assert.equal(decoded.entries[0]?.original.use_regex, true)
  assert.equal(decoded.entries[0]?.entry.useRegex, undefined)
  assert.deepEqual(decoded.entries[0]?.entry.secondary, ['blue'])
  assert.equal(decodeBook({ spec: 'lorebook_v3', data: book }).entries[0]?.entry.useRegex, true)
  for (const [greeting, expected] of [
    ['river', false],
    ['blue river', true],
    ['blue riverside', false],
    ['blue OCEAN', true],
  ] as const) {
    const actor = store.characters.create({ name: 'Reader', greeting, characterBook: book })
    const chat = store.start(1, { actors: [actor.id], muted: [] })
    assert.equal(view(chat, actor.id).includes(row.content), expected)
    assert.equal(store.characters.get(actor.id).characterBook?.entries[0]?.use_regex, true)
  }
})
