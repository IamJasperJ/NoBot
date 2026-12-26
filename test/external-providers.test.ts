import assert from 'node:assert/strict'
import { test } from 'node:test'
import { gzipSync } from 'node:zlib'
import { cardSource } from '../src/characters/cards.ts'
import { isAllowedHost, providerHosts } from '../src/imports/policy.ts'
import { type Download, downloadSource, resolveSource } from '../src/imports/providers.ts'
import type { RemoteFetch } from '../src/imports/transport.ts'

const uuid = 'b5fe729c-8740-4da2-95c2-0671888cefb3'
const hash = 'a'.repeat(32)
const image = Buffer.from('iVBORw0KGgo=', 'base64')

function fixture(...bodies: unknown[]) {
  const calls: { url: URL; init: Parameters<RemoteFetch>[1] }[] = []
  const fetch: RemoteFetch = async (url, init) => {
    assert.ok(bodies.length > 0, 'Unexpected remote request')
    if (init?.destination) assert.ok(isAllowedHost(url.hostname, providerHosts[init.destination]))
    calls.push({ url, init })
    const body = bodies.shift()
    return Buffer.isBuffer(body)
      ? { bytes: body, type: 'application/octet-stream' }
      : { bytes: Buffer.from(JSON.stringify(body)), type: 'application/json' }
  }
  return { fetch, calls }
}

function readCard(content: Download) {
  assert.equal(content.kind, 'character')
  return cardSource(content.bytes).read(0).card
}

test('External links and short identifiers route only to the requested service', () => {
  for (const [input, short] of [
    ['https://www.characterhub.org/characters/alice/story?lang=en', 'alice/story'],
    ['https://chub.ai/lorebooks/作者/风景/', 'lorebooks/作者/风景'],
    [`https://pygmalion.chat/character/${uuid}`, uuid],
    [`https://pygmalion.chat/?id=${uuid}`, uuid],
    [`https://janitorai.com/#${uuid}`, `${uuid}_character`],
    [`https://perchance.org/ai-character-chat?data=旅人%20A~${hash}.gz`, `旅人 A~${hash}.gz`],
    [`https://janitorai.com/characters/${uuid}_character-name`, `${uuid}_character`],
    ['https://aicharactercards.com/character-cards/author/project/', 'AICC/author/project'],
    [`https://perchance.org/ai-character-chat?data=Guide~${hash}.gz`, `Guide~${hash}.gz`],
  ] as const)
    assert.deepEqual(resolveSource(input), resolveSource(short))
  assert.equal(resolveSource('characters/alice/story').kind, 'character')
  assert.equal(resolveSource('lorebooks/alice/story').kind, 'lorebook')
  for (const input of [
    'https://alice:secret@chub.ai/a/b',
    'https://chub.ai:4000/a/b',
    'file:///tmp/card.png',
    'https://chub.ai/characters/author/%2fpath',
    'https://chub.ai.evil.example/characters/a/b',
    'https://other.example/card.png',
    'a/../b',
    'a/%00',
    'lorebooks/only-creator',
    'AICC/a/',
    'bad-id',
  ]) {
    assert.throws(() => resolveSource(input), { name: 'DomainError' }, input)
  }
})

test('Chub definitions supply the prompt, related books and metadata independently of their image', async () => {
  const references = [{ id: 42, path: 'lorebooks/author/book', commit_ref: 'main' }]
  const book = { entries: [{ keys: ['pier'], content: 'Eastern coast' }] }
  const { fetch, calls } = fixture(
    {
      node: {
        max_res_url: 'https://avatars.charhub.io/avatars/author/project.png',
        topics: ['City'],
        related_lorebooks: references,
        definition: {
          name: 'Guide',
          personality: 'Description',
          tavern_personality: 'Traits',
          first_message: 'Meet {{user}}',
          description: 'Notes',
          alternate_greetings: ['Walk'],
          embedded_lorebook: book,
          extensions: { chub: { id: 1, related_lorebooks: [] }, vendor: true },
        },
      },
    },
    image,
  )
  const result = await downloadSource(resolveSource('author/project'), fetch)
  assert.equal(result.kind, 'character')
  assert.equal(calls[0]?.url.href, 'https://api.chub.ai/api/characters/author/project?full=true')
  assert.deepEqual(result.avatar, image)
  const card = readCard(result)
  assert.equal(card.creator, 'author')
  assert.equal(card.personality, 'Traits')
  assert.equal(card.description, 'Description')
  assert.equal(card.creatorNotes, 'Notes')
  assert.equal(card.greeting, 'Meet {{user}}')
  assert.equal(card.characterBook?.entries[0]?.content, 'Eastern coast')
  assert.deepEqual(card.alternateGreetings, ['Walk'])
  assert.deepEqual(card.tags, ['City'])
  assert.deepEqual(card.extensions, { vendor: true, chub: { id: 1, related_lorebooks: references } })
})

test('A Chub lorebook resolves its repository ID and keeps the original entry shape', async () => {
  const book = { entries: { 0: { key: ['river'], content: 'A bridge' } } }
  const { fetch, calls } = fixture({ node: { id: 45, name: 'Bridge' } }, book)
  const result = await downloadSource(resolveSource('lorebooks/writer/bridge'), fetch)
  assert.deepEqual(result, { kind: 'lorebook', name: 'Bridge', book })
  assert.equal(calls[0]?.url.pathname, '/api/lorebooks/writer/bridge')
  assert.equal(calls[1]?.url.pathname, '/api/v4/projects/45/repository/files/raw%252Fsillytavern_raw.json/raw')
  const direct = fixture(book)
  await downloadSource(resolveSource('lorebooks/45'), direct.fetch)
  assert.equal(direct.calls[0]?.url.href, calls[1]?.url.href)
})

test('Pygmalion JSON and compressed Perchance cards retain their avatar and custom data', async () => {
  const pyg = fixture(
    {
      character: {
        spec: 'chara_card_v2',
        spec_version: '2.0',
        data: { name: 'Reader', avatar: 'https://cdn.pygmalion.chat/icon.png' },
      },
    },
    image,
  )
  const first = await downloadSource(resolveSource(uuid), pyg.fetch)
  assert.equal(first.kind, 'character')
  assert.equal(readCard(first).name, 'Reader')
  assert.deepEqual(first.avatar, image)
  assert.equal(pyg.calls[0]?.url.pathname, `/api/export/character/${uuid}/v2`)
  const payload = {
    name: 'Captain',
    roleInstruction: 'Sail',
    reminderMessage: 'Explore',
    customData: { code: 'inert' },
    avatar: { url: `data:image/png;base64,${image.toString('base64')}` },
  }
  const archive = fixture(gzipSync(JSON.stringify({ addCharacter: payload })))
  const second = await downloadSource(resolveSource(`Captain~${hash}.gz`), archive.fetch)
  assert.equal(second.kind, 'character')
  assert.deepEqual(second.avatar, image)
  assert.equal(readCard(second).description, 'Sail')
  assert.equal(readCard(second).personality, 'Explore')
  assert.deepEqual(readCard(second).extensions.perchance_data, {
    slug: `${hash}.gz`,
    char_url: `https://user.uploads.dev/file/${hash}.gz`,
    uuid: null,
    avatar_url: null,
    folder_path: null,
    folder_name: null,
    custom_data: payload.customData,
  })
})

test('Image providers preserve downloaded bytes for the shared PNG variant chooser', async () => {
  const janitor = fixture({ status: 'ok', downloadUrl: 'https://cdn.jannyai.com/stored/card.png' }, image)
  assert.deepEqual(await downloadSource(resolveSource(`${uuid}_character_name`), janitor.fetch), {
    kind: 'character',
    bytes: image,
    avatar: undefined,
  })
  assert.equal(janitor.calls[0]?.init?.method, 'POST')
  assert.equal(janitor.calls[0]?.init?.body, JSON.stringify({ characterId: uuid }))
  for (const [input, expected] of [
    ['AICC/user/name', 'https://aicharactercards.com/wp-json/pngapi/v1/image/user/name'],
    [
      `https://realm.risuai.net/character/${uuid}`,
      `https://realm.risuai.net/api/v1/download/png-v3/${uuid}?non_commercial=true`,
    ],
    ['https://files.example/card.png?version=4', 'https://files.example/card.png?version=4'],
  ] as const) {
    const { fetch, calls } = fixture(image)
    const data = await downloadSource(resolveSource(input, ['files.example']), fetch)
    assert.equal(data.kind, 'character')
    assert.deepEqual(data.bytes, image)
    assert.equal(calls[0]?.url.href, expected)
  }
})

test('Provider metadata cannot grant access to arbitrary hosts, and corrupt payloads do not create partial cards', async () => {
  for (const [input, body] of [
    [
      'writer/card',
      { node: { definition: { name: 'Demo' }, max_res_url: 'https://avatars.charhub.io.untrusted.example/file' } },
    ],
    [uuid, { character: { data: { avatar: 'https://127.0.0.1/icon' } } }],
    [`${uuid}_character`, { status: 'ok', downloadUrl: 'https://files.example/private' }],
  ] as const) {
    const { fetch, calls } = fixture(body)
    await assert.rejects(downloadSource(resolveSource(input, ['files.example']), fetch), { code: 'IMPORT_HOST_DENIED' })
    assert.equal(calls.length, 1)
  }
  for (const [input, body] of [
    ['lorebooks/12', { missing: 'entries' }],
    ['lorebooks/user/project', { node: { id: '../' } }],
    [`x~${hash}.gz`, Buffer.from('bad gzip')],
    [uuid, { character: null }],
  ] as const)
    await assert.rejects(downloadSource(resolveSource(input), fixture(body).fetch), { code: 'INVALID_IMPORT_PAYLOAD' })
})
