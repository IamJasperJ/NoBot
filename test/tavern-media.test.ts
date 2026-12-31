import './setup.ts'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { type TestContext, test } from 'node:test'
import { zipSync } from 'fflate'
import { tavernKinds } from '../shared/tavern-import.ts'
import { localReply, packReply } from '../src/chats/message.ts'
import { ChatStore } from '../src/chats/store.ts'
import { runImport, selectItems } from '../src/imports/tavern/run.ts'
import { openLocalDatabase } from '../src/storage/database.ts'
import { accountsFixture, storage } from './accounts-fixture.ts'

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
)
const gif = Buffer.from('R0lGODlhAQABAAAAACwAAAAAAQABAAA=', 'base64')
const mp4 = Buffer.from('000000146674797069736f6d0000020069736f6d', 'hex')

function wav(size = 512) {
  const bytes = Buffer.alloc(size)
  bytes.write('RIFF')
  bytes.writeUInt32LE(size - 8, 4)
  bytes.write('WAVEfmt ', 8)
  bytes.writeUInt32LE(16, 16)
  bytes.writeUInt16LE(1, 20)
  bytes.writeUInt16LE(1, 22)
  bytes.writeUInt32LE(8000, 24)
  bytes.writeUInt32LE(16000, 28)
  bytes.writeUInt16LE(2, 32)
  bytes.writeUInt16LE(16, 34)
  bytes.write('data', 36)
  bytes.writeUInt32LE(size - 44, 40)
  return bytes
}
function importStory(t: TestContext, messages: unknown[], files: Record<string, Buffer> = {}) {
  const db = new DatabaseSync(':memory:')
  const store = new ChatStore(db)
  t.after(() => store.close())
  const bytes = Buffer.from(
    zipSync({
      'characters/Reader.json': Buffer.from(JSON.stringify({ name: 'Reader' })),
      'chats/Reader/story.jsonl': Buffer.from(messages.map((row) => JSON.stringify(row)).join('\n')),
      ...files,
    }),
  )
  const preview = runImport(db, store, bytes)
  assert.equal(db.prepare('SELECT count(*) n FROM playback_clips').get()?.n, 0)
  const result = runImport(db, store, bytes, selectItems(preview, tavernKinds))
  const item = result.items.find((i) => i.kind === 'chats')
  assert.ok(item?.chatId, JSON.stringify(result))
  const chat = store.cursor(item.chatId)
  return { db, store, chat, item }
}

test('Imported media-only turns stay visible, never contribute empty model turns and survive forks and versions', async (t) => {
  const { store, chat, db } = importStory(
    t,
    [
      { is_user: true, mes: 'Tell me more' },
      {
        is_user: false,
        is_system: true,
        name: 'Reader',
        mes: '',
        extra: {
          media: [
            { type: 'image', url: '/user/images/scene.png' },
            { type: 'audio', url: 'user/audio/message.wav' },
            { type: 'video', url: 'user/images/scene.mp4' },
            { type: 'image', url: 'images/scene.png' },
          ],
          media_index: 2,
        },
      },
      { is_user: true, mes: '', extra: { media: [{ type: 'audio', url: 'user/audio/message.wav' }] } },
    ],
    { 'user/images/scene.png': png, 'user/audio/message.wav': wav(), 'user/images/scene.mp4': mp4 },
  )
  const [, reply, user] = store.timeline.page(chat)
  const gallery = reply!.illustrations!
  assert.equal(gallery.index, 2)
  assert.equal(gallery.urls.length, 3)
  assert.match(gallery.urls[1]!, /^\/api\/clips\/audio\//)
  assert.match(gallery.urls[2]!, /^\/api\/clips\/video\//)
  assert.equal(user!.illustrations!.urls[0], gallery.urls[1])
  assert.equal(db.prepare('SELECT count(*) n FROM playback_clips').get()?.n, 2)
  assert.ok(reply?.excluded && user?.excluded)
  assert.equal(store.transcript(chat).length, 1)
  assert.throws(() => store.play.visibility(chat, user!.id, false), { code: 'MESSAGE_UNAVAILABLE' })
  assert.throws(() => store.play.visibility(chat, reply!.id, false), { code: 'MESSAGE_UNAVAILABLE' })
  assert.throws(() => packReply([localReply('')]), { code: 'EMPTY_MODEL_REPLY' })
  const version = store.saveVersion(chat)
  const fork = await store.files.fork(chat)
  const restored = await store.files.restore({ world: 1, version, title: 'Recovered' })
  for (const copy of [fork, restored]) {
    assert.deepEqual(store.timeline.page(copy)[1]?.illustrations, gallery)
    assert.equal(store.transcript(copy).length, 1)
  }
  const changed = store.edit(chat, reply!.id, 'A rainy morning').cursor
  const visible = store.play.visibility(changed, reply!.id, false)
  assert.equal(store.transcript(visible).length, 2)
})

test('Mixed galleries preserve active media across invalid entries, edits and deletions without exposing raw paths', (t) => {
  const { store, chat, item, db } = importStory(
    t,
    [
      {
        is_user: false,
        name: 'Reader',
        mes: 'Welcome',
        extra: {
          media: [
            { url: 'user/videos/sample.mp4', type: 'video' },
            { url: 'https://example.invalid/photo.png', type: 'image' },
            { url: 'user/images/missing.png', type: 'image' },
            { url: `data:image/png;base64,${png.toString('base64')}`, type: 'image' },
            { url: `data:image/gif;base64,${gif.toString('base64')}`, type: 'image' },
            { url: 'user/images/voice.wav', type: 'audio' },
            { url: 'user/images/scene.png', type: 'image' },
            { url: 'user/videos/not-a-video.mp4', type: 'video' },
          ],
          media_index: 4,
        },
      },
    ],
    {
      'user/videos/sample.mp4': mp4,
      'user/images/voice.wav': wav(),
      'user/images/scene.png': png,
      'user/videos/not-a-video.mp4': Buffer.from('<html>not media</html>'),
    },
  )
  const gallery = store.timeline.page(chat)[0]!.illustrations!
  assert.equal(gallery.urls.length, 4)
  assert.equal(gallery.index, 1)
  assert.ok(item.warnings.length >= 4)
  const raw = JSON.stringify(db.prepare('SELECT data FROM message_metadata').all())
  assert.doesNotMatch(raw, /data:image|example.invalid|scene.png|media_index/)
  const id = chat.leaf!
  store.timeline.illustration(chat, id, [gallery.urls[2]!], false)
  assert.equal(store.timeline.page(chat)[0]?.illustrations?.index, 2)
  store.timeline.removeIllustration(chat, id, gallery.urls[1]!)
  assert.deepEqual(store.timeline.page(chat)[0]?.illustrations, {
    urls: [gallery.urls[0], gallery.urls[2], gallery.urls[3]],
    index: 1,
  })
  store.timeline.removeIllustration(chat, id, gallery.urls[2]!)
  assert.deepEqual(store.timeline.page(chat)[0]?.illustrations, { urls: [gallery.urls[0], gallery.urls[3]], index: 1 })
  assert.throws(() => store.timeline.illustration(chat, id, [gallery.urls[0]!], true), { code: 'CHAT_IMAGE_NOT_FOUND' })
})

test('Playback supports bounded byte ranges, validates MIME and never reads media from a different account', async (t) => {
  const root = storage(t)
  const store = new ChatStore(openLocalDatabase('nobot', root))
  const bytes = wav(280000)
  const path = store.clips.add(bytes, 'audio')!
  assert.equal(store.clips.add(bytes, 'video'), undefined)
  store.close()
  const { admin, member, service } = await accountsFixture(t, root)
  try {
    const url = path.slice('/api'.length)
    const range = async (value: string) => admin.raw(url, 'GET', undefined, { range: value })
    const first = await range('bytes=0-3')
    assert.equal(first.status, 206)
    assert.equal(first.headers.get('content-range'), 'bytes 0-3/280000')
    assert.equal(first.headers.get('content-type'), 'audio/wav')
    assert.equal(await first.text(), 'RIFF')
    const end = await range('bytes=-7')
    assert.equal(end.status, 206)
    assert.equal((await end.arrayBuffer()).byteLength, 7)
    const partial = await range('bytes=279996-')
    assert.equal(partial.status, 206)
    assert.equal((await partial.arrayBuffer()).byteLength, 4)
    const invalid = await range('bytes=280000-')
    assert.equal(invalid.status, 416)
    assert.equal(invalid.headers.get('content-range'), 'bytes */280000')
    const whole = await admin.raw(url)
    assert.equal(whole.status, 200)
    assert.deepEqual(Buffer.from(await whole.arrayBuffer()), bytes)
    assert.equal((await admin.raw(url.replace('/audio/', '/video/'))).status, 404)
    assert.equal((await member.raw(url)).status, 404)
  } finally {
    await service.close()
  }
})
