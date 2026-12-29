import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { type TestContext, test } from 'node:test'
import { strToU8, zipSync } from 'fflate'
import { maxUploadBytes } from '../shared/images.ts'
import { maxCardBytes } from '../shared/imports.ts'
import { cardSource, exportCard } from '../src/characters/cards.ts'
import type { Character } from '../src/characters/character.ts'
import { ChatStore } from '../src/chats/store.ts'
import { createWorkspace } from '../src/server/workspace.ts'

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
)
const json = (input: unknown) => strToU8(JSON.stringify(input))
const zip = (files: Record<string, Uint8Array>) => Buffer.from(zipSync(files))
const envelope = {
  spec: 'chara_card_v3',
  spec_version: '3.0',
  data: {
    name: 'Keeper',
    first_mes: 'Hello {{user}}',
    extensions: { sample: { attr: true } },
    assets: [
      { type: 'icon', name: 'other', uri: 'embeded://icons/alt.png', ext: '.png' },
      { type: 'icon', name: 'main', uri: 'embedded://icons/main.png', ext: 'png', extra: 1 },
      { type: 'emotion', name: 'look', uri: '__asset:face.png', ext: 'png' },
      { type: 'background', name: 'outdoors', uri: 'https://example.invalid/img.png', ext: 'png' },
    ],
    character_book: { entries: [{ keys: ['book'], content: 'A Library' }] },
  },
}
function setup(t: TestContext) {
  const db = new DatabaseSync(':memory:')
  const api = createWorkspace(new ChatStore(db))
  t.after(() => api.close())
  const send = (source: Uint8Array | string, params = '') =>
    api.app.request(`http://localhost/api/characters/import${params}`, {
      method: 'POST',
      headers: { 'x-nobot': '1' },
      body: typeof source === 'string' ? source : new Uint8Array(source),
    })
  return { db, store: api.store, send, app: api.app }
}
test('CHARX keeps referenced assets and metadata across import and PNG re-export, and supports prefixed archives', async (t) => {
  const { store, send } = setup(t)
  const packed = zip({ 'card.json': json(envelope), 'icons/alt.png': png, 'icons/main.png': png, 'face.png': png })
  for (const input of [
    packed,
    Buffer.concat([Buffer.from([255, 216, 255, 217]), packed]),
    Buffer.concat([png, packed]),
  ]) {
    const result = await send(input)
    assert.equal(result.status, 201)
    const card = (await result.json()) as Character
    assert.deepEqual(store.images.get(card.avatar!.split('/').at(-1)!).body, png)
    assert.deepEqual(card.extensions, envelope.data.extensions)
    assert.equal(card.characterBook?.entries[0]?.content, 'A Library')
    const assets = card.v3!.assets!
    assert.equal(assets.length, 4)
    assert.equal(assets[1]?.extra, 1)
    assert.equal(assets[3]!.uri, envelope.data.assets[3]!.uri)
    assert.equal(assets[2]!.uri, `data:image/png;base64,${png.toString('base64')}`)
    assert.deepEqual(exportCard(store.images.import(store.images.exportPng(card))), exportCard(card))
  }
})
test('BYAF lets the user choose a character, keeps scenario greetings, images, examples and lore without replaying history', async (t) => {
  const { store, send, db } = setup(t)
  const file = zip({
    'manifest.json': json({
      characters: ['people/one.json', 'people/two.json'],
      author: { name: 'Writer', backyardURL: 'https://example.invalid' },
      scenarios: ['day.json', 'night.json'],
    }),
    'people/one.json': json({ name: 'A' }),
    'people/two.json': json({
      displayName: 'B',
      persona: '{character} reads.',
      images: [{ path: 'B.png' }],
      loreItems: [{ key: 'sea, coast', value: '{{user}} was here.' }],
      extensions: { test: true },
    }),
    'people/B.png': png,
    'bg.png': png,
    'day.json': json({
      firstMessages: [{ text: 'Hello {user}' }],
      narrative: 'A day',
      backgroundImage: 'bg.png',
      formattingInstructions: 'Write as {character}',
      exampleMessages: [{ text: '#{character}: A' }],
      messages: [{ text: 'Never replay' }],
    }),
    'night.json': json({ firstMessages: [{ text: 'Night' }] }),
  })
  const preview = await send(file)
  assert.equal(preview.status, 200)
  assert.equal(((await preview.json()) as { variants: unknown[] }).variants.length, 2)
  assert.equal(store.characters.list().length, 0)
  const response = await send(file, '?variant=1')
  assert.equal(response.status, 201)
  const card = (await response.json()) as Character
  assert.equal(card.name, 'B')
  assert.equal(card.creator, 'Writer')
  assert.equal(card.greeting, 'Hello {{user}}')
  assert.deepEqual(card.alternateGreetings, ['Night'])
  assert.equal(card.systemPrompt, 'Write as {{char}}')
  assert.equal(card.exampleDialogue, '<START>\n{{char}}: A')
  assert.deepEqual(card.characterBook?.entries[0]?.keys, ['sea', 'coast'])
  assert.equal(card.v3?.assets?.length, 2)
  assert.equal(card.extensions.test, true)
  assert.equal(db.prepare('SELECT count(*) n FROM chats').get()?.n, 0)
  assert.ok(!JSON.stringify(card).includes('Never replay'))
})
test('Safe single-document YAML character import maps context and rejects aliases, duplicate keys, multi-documents and unsupported tags', async (t) => {
  const { store, send } = setup(t)
  const response = await send(
    'name: Hello\ncontext: |-\n  {{char}} helps.\ngreeting: Welcome!\nextensions:\n  extra: true\n',
  )
  assert.equal(response.status, 201)
  const card = (await response.json()) as Character
  assert.equal(card.description, '{{char}} helps.')
  assert.equal(card.greeting, 'Welcome!')
  assert.equal(card.extensions.extra, true)
  for (const invalid of ['name: &a A\ndescription: *a', 'name: A\nname: B', 'name: A\n---\nname: B', 'name: !bad A']) {
    assert.equal((await send(invalid)).status, 400)
  }
  assert.equal(store.characters.list().length, 1)
})
test('Archive validation covers traversal, directory collisions, duplicate files, corrupt metadata and expansion limits before persistence', async (t) => {
  const { store, db, send } = setup(t)
  const small = { 'card.json': json({ ...envelope, data: { name: 'A', assets: [] } }) }
  const symlink = Buffer.from(zipSync({ ...small, link: [png, { attrs: 0xa1ff0000 }] }))
  const corrupt = zip(small)
  const compressed = corrupt.indexOf('card.json') + 9
  corrupt.writeUInt8(corrupt.readUInt8(compressed) ^ 1, compressed)
  const forged = zip({ ...small, 'asset.bin': new Uint8Array(512 * 1024) })
  const entry = forged.lastIndexOf('asset.bin') - 46
  forged.writeUInt32LE(1, entry + 24)
  forged.writeUInt32LE(0xd202ef8d, entry + 16)
  const offset = forged.readUInt32LE(entry + 42)
  forged.writeUInt32LE(1, offset + 22)
  forged.writeUInt32LE(0xd202ef8d, offset + 14)
  const over = zip({ ...small, huge: new Uint8Array(maxUploadBytes + 1) })
  const many = zip({
    ...small,
    ...Object.fromEntries(Array.from({ length: 512 }, (_, i) => [String(i), new Uint8Array()])),
  })
  for (const input of [over, many]) assert.throws(() => cardSource(input), { code: 'CARD_ARCHIVE_LIMIT' })
  for (const input of [
    zip({ 'card.json': json(envelope) }),
    zip({ ...small, '../hidden': png }),
    zip({ ...small, '/danger': png }),
    zip({ ...small, 'CARD.JSON': json({}) }),
    symlink,
    corrupt,
    forged,
    over,
    many,
  ]) {
    assert.equal((await send(input)).status, 400)
  }
  assert.equal(store.characters.list().length, 0)
  assert.equal(db.prepare('SELECT count(*) n FROM images').get()?.n, 0)
})
test('Tag catalog uses world overrides and archived characters cannot be selected for a new chat', async (t) => {
  const { store, app } = setup(t)
  const original = store.characters.create({ name: 'A', tags: ['Sea'] })
  const visitor = store.characters.create({ name: 'B', tags: ['Reef'] })
  const world = store.worlds.create('Coast')
  const cast = store.cast.add(world.id, original.id)
  store.cast.update(world.id, original.id, { tags: ['Ocean'] }, cast.revision)
  const tags = async (id: number) => (await app.request(`http://localhost/api/characters/tags?world=${id}`)).json()
  assert.deepEqual(await tags(world.id), [{ tag: 'Ocean', ids: [original.id] }])
  const chat = store.start(world.id, { actors: [original.id], muted: [] })
  store.characters.setArchived(original.id, true)
  assert.deepEqual(store.cast.list(world.id), [])
  assert.equal(store.participants.list(chat)[0]?.characterId, original.id)
  assert.deepEqual(await tags(world.id), [])
  assert.deepEqual(await tags(1), [{ tag: 'Reef', ids: [visitor.id] }])
  store.characters.setArchived(original.id, false)
  assert.deepEqual(await tags(world.id), [{ tag: 'Ocean', ids: [original.id] }])
})

test('Only local card imports and replacements accept containers over the workspace limit', async (t) => {
  const { app, send } = setup(t)
  const data = JSON.stringify({ name: 'Keeper' }).padEnd(maxUploadBytes + 1)
  const created = await send(data)
  assert.equal(created.status, 201)
  const card = (await created.json()) as Character
  const request = (path: string, size: number) =>
    app.request(`http://localhost/api/characters${path}`, {
      method: 'POST',
      headers: { 'x-nobot': '1', 'content-length': String(size) },
      body: data,
    })
  assert.equal((await request(`/${card.id}/import?updatedAt=${card.updatedAt}`, data.length)).status, 200)
  assert.equal((await request('', data.length)).status, 413)
  assert.equal((await request('/remote', data.length)).status, 413)
  assert.equal((await request('/import', maxCardBytes + 1)).status, 413)
})

test('Card receipts use the stored import counts without echoing source content or scripts', async (t) => {
  const { send } = setup(t)
  const result = await send(
    JSON.stringify({
      name: 'Reader',
      first_mes: 'Private',
      extensions: { regex_scripts: [{ disabled: true }] },
      character_book: { entries: [{ content: 'Lore' }, { content: '' }] },
    }),
    '?summary=true',
  )
  assert.equal(result.status, 201)
  const { id, ...fields } = (await result.json()) as Record<string, unknown>
  assert.equal(typeof id, 'string')
  assert.deepEqual(fields, { name: 'Reader', avatar: null, rules: 1, book: { total: 2, skipped: 1 } })
})
