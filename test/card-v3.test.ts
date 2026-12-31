import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { type TestContext, test } from 'node:test'
import { crc32 } from 'node:zlib'
import { exportCard, parseCard } from '../src/characters/cards.ts'
import type { Character } from '../src/characters/character.ts'
import { ChatStore } from '../src/chats/store.ts'
import { createWorkspace } from '../src/server/workspace.ts'
import { initializeChatDatabase } from '../src/storage/schema.ts'

const envelope = {
  spec: 'chara_card_v3',
  spec_version: '3.0',
  data: {
    ...exportCard(parseCard({ name: '雪', first_mes: '{{char}}来信。' })).data,
    nickname: '小雪',
    group_only_greetings: ['<BOT>向大家挥手。', '<char>走进屋。'],
    creator_notes_multilingual: { zh: '作者注', en: 'Author' },
    source: ['https://example.invalid/source'],
    creation_date: 120,
    modification_date: 188,
    assets: [
      { type: 'icon', name: 'main', uri: 'ccdefault:', ext: 'png' },
      { type: 'emotion', name: 'smile', uri: 'data:image/png;base64,cGl4ZWw=', ext: 'png', vendor: true },
      { type: 'background', name: 'main', uri: 'https://example.invalid/photo', ext: 'jpeg' },
    ],
    extensions: { vendor: { code: 'not executed', enabled: true } },
    character_book: {
      name: '信件',
      token_budget: 48,
      extensions: { unknown: [3] },
      entries: [
        {
          id: 'a',
          keys: ['/hi/'],
          content: '信纸',
          use_regex: false,
          enabled: true,
          insertion_order: 3,
          extensions: { x: 1 },
        },
      ],
    },
  },
}

function setup(t: TestContext) {
  const service = createWorkspace(new ChatStore(new DatabaseSync(':memory:')))
  t.after(() => service.close())
  function request(path: string, method = 'GET', body?: unknown) {
    return service.app.request(`http://localhost/api/characters${path}`, {
      method,
      headers: { 'content-type': 'application/json', 'x-nobot': '1' },
      body: body instanceof Uint8Array ? new Uint8Array(body) : JSON.stringify(body),
    })
  }
  return { request, store: service.store }
}

test('V3 JSON and PNG preserve assets, localized notes, extensions and the base book through edits and copies', async (t) => {
  const { request, store } = setup(t)
  const response = await request('/import', 'POST', envelope)
  assert.equal(response.status, 201)
  const card = (await response.json()) as Character
  const path = `/${card.id}/export`
  assert.deepEqual(await (await request(path)).json(), envelope)
  const world = store.worlds.create('独立世界')
  const member = store.cast.add(world.id, card.id)
  store.cast.update(world.id, card.id, { name: '这里的名字', description: '本世界私设' }, member.revision)
  const v3 = { nickname: '雪儿', group_only_greetings: ['新的开场白'] }
  const updated = await request(`/${card.id}`, 'PATCH', { updatedAt: card.updatedAt, patch: { name: '雪子', v3 } })
  assert.equal(updated.status, 200)
  const expected = { ...envelope, data: { ...envelope.data, ...v3, name: '雪子' } }
  const duplicate = store.characters.duplicate(card.id)
  assert.deepEqual(exportCard(duplicate), expected)
  const png = await request(`${path}?format=png`)
  assert.equal(png.headers.get('content-type'), 'image/png')
  const bytes = Buffer.from(await png.arrayBuffer())
  assert.ok(bytes.includes('tEXtccv3\0'))
  assert.ok(!bytes.includes('tEXtchara\0'))
  const imported = await request('/import', 'POST', bytes)
  assert.equal(imported.status, 201)
  const copy = (await imported.json()) as Character
  assert.deepEqual(await (await request(`/${copy.id}/export`)).json(), expected)
  assert.ok(!store.images.get(copy.avatar!.split('/').at(-1)!).body.includes('ccv3'))
  const v2 = (await (await request(`${path}?version=2`)).json()) as typeof expected
  assert.equal(v2.spec, 'chara_card_v2')
  assert.ok(!Object.hasOwn(v2.data, 'assets'))
  assert.deepEqual(v2.data.extensions, expected.data.extensions)
  assert.deepEqual(await (await request(path)).json(), expected)
  assert.equal((await request(`${path}?version=4`)).status, 400)
})

function textChunk(png: Buffer, key: string, value: string) {
  const chunk = Buffer.from(`tEXt${key}\0${Buffer.from(value).toString('base64')}`)
  const length = Buffer.alloc(4)
  const checksum = Buffer.alloc(4)
  length.writeUInt32BE(chunk.length - 4)
  checksum.writeUInt32BE(crc32(chunk))
  return Buffer.concat([png.subarray(0, -12), length, chunk, checksum, png.subarray(-12)])
}

test('A dual PNG prefers ccv3 and never falls back to chara if ccv3 is invalid', async (t) => {
  const { request, store } = setup(t)
  const old = store.characters.create({ name: '旧名' })
  const png = store.images.exportPng(old)
  const addV3 = (payload: unknown) => textChunk(png, 'ccv3', JSON.stringify(payload))
  const imported = store.images.import(addV3(envelope))
  assert.deepEqual(exportCard(imported), envelope)
  for (const invalid of [
    exportCard(old),
    { ...envelope, data: { ...envelope.data, group_only_greetings: 123 } },
    { ...envelope, data: { ...envelope.data, assets: [{ type: 'icon' }] } },
  ]) {
    assert.equal((await request('/import', 'POST', addV3(invalid))).status, 400)
  }
  assert.equal(store.characters.list().length, 1)
})

test('Conflicting PNG records require an explicit choice before any card is created', async (t) => {
  const { request, store } = setup(t)
  const first = store.characters.create({
    name: 'Journal',
    greeting: 'Opening',
    alternateGreetings: ['One', 'Two'],
    tags: ['A'],
    creatorNotes: 'Notes',
  })
  const second = {
    ...exportCard(first).data,
    first_mes: '.',
    alternate_greetings: ['Three'],
    tags: [],
    creator_notes: '',
    avatar: 'https://example.invalid/old.png',
  }
  const png = store.images.exportPng(first)
  const file = textChunk(png, 'chara', JSON.stringify({ spec: 'chara_card_v2', spec_version: '2.0', data: second }))
  const response = await request('/import', 'POST', file)
  assert.equal(response.status, 200)
  const { variants } = (await response.json()) as {
    variants: { index: number; opening: string; alternates: number; tags: number }[]
  }
  assert.deepEqual(
    variants.map((v) => [v.index, v.opening, v.alternates, v.tags]),
    [
      [0, 'Opening', 2, 1],
      [1, '.', 1, 0],
    ],
  )
  assert.throws(() => store.images.import(file), { code: 'INVALID_CARD_VARIANT' })
  for (const index of ['-1', 'invalid', '2', ''])
    assert.equal((await request(`/import?variant=${index}`, 'POST', file)).status, 400)
  assert.equal(store.characters.list().length, 1)
  for (const [index, expected] of [exportCard(first).data, second].entries()) {
    const chosen = await request(`/import?variant=${index}`, 'POST', file)
    assert.equal(chosen.status, 201)
    const item = (await chosen.json()) as Character
    assert.deepEqual(exportCard(item).data, expected)
    assert.match(item.avatar!, /^\/api\/images\//)
    assert.ok(!store.images.get(item.avatar!.split('/').at(-1)!).body.includes('chara'))
  }
  const repeat = textChunk(png, 'chara', JSON.stringify(exportCard(first)))
  assert.equal((await request('/import', 'POST', repeat)).status, 201)
})

test('Multiple V3 records take priority over V2 and invalid choices cannot overwrite valid cards', async (t) => {
  const { request, store } = setup(t)
  const png = store.images.exportPng(store.characters.create({ name: 'Legacy' }))
  const file = textChunk(textChunk(png, 'ccv3', 'not JSON'), 'ccv3', JSON.stringify(envelope))
  const { variants } = (await (await request('/import', 'POST', file)).json()) as {
    variants: { invalid?: boolean; version?: number }[]
  }
  assert.equal(variants.length, 2)
  assert.equal(variants[0]?.invalid, true)
  assert.equal(variants[1]?.version, 3)
  assert.equal((await request('/import?variant=0', 'POST', file)).status, 400)
  const result = await request('/import?variant=1', 'POST', file)
  assert.deepEqual(exportCard((await result.json()) as Character), envelope)
})

test('Embedded PNG assets stay portable without leaking card metadata into the avatar', (t) => {
  const { store } = setup(t)
  const png = store.images.exportPng(store.characters.create({ name: '云' }))
  const asset = { type: 'emotion', name: 'smile', uri: '__asset:Face/HAPPY.png', ext: 'png' }
  const payload = { ...envelope, data: { ...envelope.data, assets: [asset] } }
  const source = textChunk(png, 'ccv3', JSON.stringify(payload))
  assert.throws(() => store.images.import(source), { code: 'INVALID_CHARACTER_CARD' })
  const card = store.images.import(textChunk(source, 'chara-ext-asset_:Face/HAPPY.png', 'pixel'))
  assert.equal(exportCard(card).data.assets?.[0]?.uri, 'data:application/octet-stream;base64,cGl4ZWw=')
  assert.ok(!store.images.get(card.avatar!.split('/').at(-1)!).body.includes('HAPPY'))
})

test('Only groups see the extra greetings and a nickname changes macros without renaming the speaker', (t) => {
  const { store } = setup(t)
  const a = store.characters.create(parseCard(envelope))
  const b = store.characters.create({ name: '云' })
  const solo = store.start(1, { actors: [a.id], muted: [] })
  assert.deepEqual(
    store.greetings(solo).lines.map((line) => line.text),
    ['小雪来信。'],
  )
  const group = store.start(1, { actors: [a.id, b.id], muted: [] }, {}, 2)
  assert.deepEqual(
    store.greetings(group).lines.map((line) => line.text),
    ['小雪来信。', '小雪向大家挥手。', '小雪走进屋。'],
  )
  assert.equal(store.history(group)[0]?.speakerName, '雪')
  assert.equal(store.history(group)[0]?.content, '小雪走进屋。')
})

test('An existing card library keeps V2 cards and never loads V3 assets into chat participants', (t) => {
  const db = new DatabaseSync(':memory:')
  const store = new ChatStore(db)
  t.after(() => store.close())
  const classic = store.characters.create({ name: '旧卡' })
  db.exec('DROP TABLE character_assets')
  initializeChatDatabase(db)
  assert.deepEqual(store.characters.get(classic.id), classic)
  const card = store.characters.create(parseCard(envelope))
  const chat = store.start(1, { actors: [card.id], muted: [] })
  const participant = store.participants.list(chat)[0]!
  assert.equal(participant.data.v3?.nickname, '小雪')
  assert.equal(participant.data.v3?.assets, undefined)
  assert.equal(db.prepare('SELECT count(*) AS n FROM character_assets').get()?.n, 1)
  assert.throws(
    () =>
      store.transaction(() => {
        store.characters.update(card.id, { v3: { group_only_greetings: [], assets: [] } })
        throw new Error('abort')
      }),
    /abort/,
  )
  assert.deepEqual(exportCard(store.characters.get(card.id)), envelope)
})

test('Explicit conversion to V3 derives use_regex without mutating a V2 card', (t) => {
  const { store } = setup(t)
  const card = store.characters.create({
    name: '云',
    characterBook: {
      entries: [
        { keys: ['snow'], content: '雪' },
        { keys: ['/rain/i'], content: '雨' },
      ],
    },
  })
  const upgraded = exportCard(card, '3')
  assert.equal(upgraded.spec_version, '3.0')
  assert.deepEqual(upgraded.data.group_only_greetings, [])
  assert.deepEqual(
    upgraded.data.character_book?.entries.map((e) => e.use_regex),
    [false, true],
  )
  assert.deepEqual(exportCard(store.images.import(store.images.exportPng(card, undefined, '3'))), upgraded)
  assert.equal(exportCard(card).spec, 'chara_card_v2')
  assert.ok(!Object.hasOwn(card.characterBook!.entries[0]!, 'use_regex'))
})
test('Replacing a card keeps its ID, portrait and branches while dropping superseded V3 assets and extensions', async (t) => {
  const { request, store } = setup(t)
  const first = store.characters.create(parseCard(envelope))
  const original = store.images.exportPng(first)
  const card = (await (await request('/import', 'POST', original)).json()) as Character
  const chat = store.start(1, { actors: [card.id], muted: [] })
  const history = store.history(chat)
  const path = `/${card.id}/import?updatedAt=${card.updatedAt}`
  const next = { name: 'Next', first_mes: 'Welcome', extensions: { new: true } }
  assert.equal((await request(`/${card.id}/import`, 'POST', next)).status, 400)
  const saved = await request(path, 'POST', next)
  assert.equal(saved.status, 200)
  const updated = (await saved.json()) as Character
  assert.equal(updated.id, card.id)
  assert.equal(updated.avatar, card.avatar)
  assert.deepEqual(updated.extensions, next.extensions)
  assert.equal(updated.v3, undefined)
  assert.equal(updated.greeting, 'Welcome')
  assert.equal((await request(path, 'POST', envelope)).status, 409)
  assert.equal(store.characters.get(card.id).name, 'Next')
  assert.deepEqual(store.history(chat), history)
  assert.equal(store.participants.list(chat)[0]?.characterId, card.id)
  assert.equal(store.characters.list().length, 2)
})

test('Remote import rejects wrong resource kinds and untrusted addresses without writing a card', async (t) => {
  const { request, store } = setup(t)
  for (const source of ['lorebooks/author/path', 'http://127.0.0.1/file.png', 'https://private.example/unsafe']) {
    const res = await request('/remote', 'POST', { source })
    assert.equal(res.status, 400)
  }
  assert.equal(store.characters.list().length, 0)
})
