import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { crc32, deflateSync } from 'node:zlib'
import { zipSync } from 'fflate'
import { maxCardBytes } from '../shared/imports.ts'
import { cardSource, imageType, pngPayload } from '../src/characters/cards.ts'
import { ChatStore } from '../src/chats/store.ts'
import { createWorkspace } from '../src/server/workspace.ts'

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
)
const jpeg = Buffer.from([255, 216, 255, 219, 255, 217])
const avif = Buffer.from('00000018667479706d696631000000006d69616661766966', 'hex')
const envelope = (assets: unknown[] = []) => ({
  spec: 'chara_card_v3',
  spec_version: '3.0',
  data: { name: 'Guide', assets },
})
const encode = (value: unknown) => Buffer.from(Buffer.from(JSON.stringify(value)).toString('base64'))
function chunk(type: string, key: string, payload: Buffer) {
  const content = Buffer.concat([Buffer.from(`${type}${key}\0`), payload])
  const header = Buffer.alloc(4),
    check = Buffer.alloc(4)
  header.writeUInt32BE(content.length - 4)
  check.writeUInt32BE(crc32(content))
  return Buffer.concat([header, content, check])
}
function image(...parts: Buffer[]) {
  return Buffer.concat([png.subarray(0, -12), ...parts, png.subarray(-12)])
}
function international(key: string, data: Buffer, compressed: boolean) {
  return chunk(
    'iTXt',
    key,
    Buffer.concat([
      Buffer.from([Number(compressed), 0]),
      Buffer.from('zh-Hans\0翻译\0'),
      compressed ? deflateSync(data) : data,
    ]),
  )
}

test('Compressed and plain multilingual PNG metadata retain the preferred card and the embedded JPEG', () => {
  const payload = encode(envelope([{ name: 'main', uri: '__asset:表情.JPG', ext: '.JPG', type: 'icon' }]))
  for (const compressed of [true, false]) {
    const file = image(
      chunk('tEXt', 'chara', encode({ name: 'Legacy' })),
      international('ccv3', payload, compressed),
      international('chara-ext-asset_:表情.JPG', Buffer.from(jpeg.toString('base64')), compressed),
    )
    const { card, avatar } = cardSource(file).read(0)
    assert.equal(card.name, 'Guide')
    assert.deepEqual(avatar, jpeg)
    assert.equal(card.v3?.assets?.[0]?.uri, `data:image/jpeg;base64,${jpeg.toString('base64')}`)
  }
  const raw = encode({ entries: [] })
  const packet = image(
    chunk('zTXt', 'naidata', Buffer.concat([Buffer.of(0), deflateSync(raw)])),
    international('ccv3', payload, true),
  )
  assert.equal(pngPayload(packet, 'naidata').toString(), '{"entries":[]}')
})
test('PNG corruption is rejected before saving and compressed text shares a budget across chunks', (t) => {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  t.after(() => store.close())
  for (const invalid of [Buffer.of(2, 0, 0, 0), Buffer.of(1, 5, 0, 0), Buffer.of(0, 0, 1), Buffer.of(1, 0, 0, 0, 1)]) {
    assert.throws(() => cardSource(image(chunk('iTXt', 'ccv3', invalid))), { code: 'PNG_CORRUPT' })
  }
  const huge = international('ccv3', Buffer.alloc(maxCardBytes / 2 + 1, 65), true)
  const file = image(huge, huge)
  assert.throws(() => cardSource(file), { code: 'CARD_TOO_LARGE' })
  const url = store.images.add(file)
  assert.deepEqual(store.images.get(url.split('/').at(-1)!).body, png)
  assert.throws(() => cardSource(image(chunk('tEXt', 'chara', Buffer.from('YWJj!')))).read(0), {
    code: 'CARD_READ_FAILED',
  })
})
test('AVIF compatible brands, primary icon checks and ancillary image diagnostics apply to CHARX imports', async (t) => {
  const service = createWorkspace(new ChatStore(new DatabaseSync(':memory:')))
  t.after(() => service.close())
  assert.equal(imageType(avif), 'image/avif')
  assert.equal(imageType(Buffer.from('00000010667479706176697300000000', 'hex')), 'image/avif')
  assert.throws(() => imageType(avif.subarray(0, 19)), { code: 'UNSUPPORTED_IMAGE' })
  const packed = (bytes: Buffer) =>
    Buffer.from(
      zipSync({
        'card.json': Buffer.from(
          JSON.stringify(
            envelope([
              { name: 'main', uri: 'embedded://main.AVIF', type: 'icon' },
              { name: 'bad', uri: 'embedded://bad.jpg', type: 'emotion' },
            ]),
          ),
        ),
        'main.AVIF': bytes,
        'bad.jpg': png,
      }),
    )
  const response = await service.app.request('http://localhost/api/characters/import?summary=true', {
    method: 'POST',
    headers: { 'x-nobot': '1' },
    body: new Uint8Array(packed(avif)),
  })
  assert.equal(response.status, 201)
  const data = (await response.json()) as { id: string; avatar: string; inactiveImages: number }
  assert.equal(data.inactiveImages, 1)
  const card = service.store.characters.get(data.id)
  const icon = service.store.images.get(data.avatar.split('/').at(-1)!)
  assert.equal(icon.type, 'image/avif')
  assert.deepEqual(icon.body, avif)
  assert.match(card.v3!.assets![1]!.uri, /^data:application\/octet-stream;/)
  assert.throws(() => service.store.images.import(packed(jpeg)), { code: 'UNSUPPORTED_IMAGE' })
  assert.deepEqual(cardSource(service.store.images.exportPng(card)).read(0).avatar, avif)
})
test('Flow YAML supports the same fields and validation as block YAML', () => {
  const parsed = cardSource(Buffer.from('{name: Guide, context: River, greeting: Hi, tags: [a, b]}')).read(0).card
  assert.equal(parsed.description, 'River')
  assert.equal(parsed.greeting, 'Hi')
  assert.deepEqual(parsed.tags, ['a', 'b'])
  for (const source of ['{name: A, name: B}', '{name: !custom A}', '{name: &a A, description: *a}']) {
    assert.throws(() => cardSource(Buffer.from(source)).read(0), { code: 'CARD_YAML_INVALID' })
  }
})
