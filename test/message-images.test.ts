import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { type TestContext, test } from 'node:test'
import {
  contentText,
  fauxProvider,
  fauxToolCall,
  type Message,
  fauxAssistantMessage as say,
} from '@earendil-works/pi-ai'
import { operation } from '../shared/generation.ts'
import { maxImageBytes, maxImages } from '../shared/images.ts'
import { ChatStore } from '../src/chats/store.ts'
import { translator } from '../src/i18n/index.ts'
import { exportHistory } from '../src/play/exchange.ts'
import { PluginHost } from '../src/plugins/host.ts'
import { models } from '../src/providers/models.ts'
import { ChatSession } from '../src/runtime/session.ts'
import { installFixture } from './tool-fixture.ts'

const vision = 'deepseek/vision'
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
)
function setup(t: TestContext) {
  const db = new DatabaseSync(':memory:')
  const store = new ChatStore(db)
  const provider = models.getProvider('deepseek')
  const fake = fauxProvider({
    provider: 'deepseek',
    models: [
      { id: 'vision', input: ['image', 'text'], contextWindow: 65536 },
      { id: 'text', input: ['text'] },
    ],
  })
  models.setProvider(fake.provider)
  process.env.DEEPSEEK_API_KEY = 'local-test'
  t.after(() => {
    if (provider) models.setProvider(provider)
    delete process.env.DEEPSEEK_API_KEY
    store.close()
  })
  const a = store.characters.create({ name: 'A' })
  const b = store.characters.create({ name: 'B' })
  const start = (group = false) => store.start(1, { actors: group ? [a.id, b.id] : [a.id], muted: [] }, { mode: 'all' })
  const photo = store.images.add(png)
  const extra = store.images.add(Buffer.from([255, 216, 255, 219, 255, 217]))
  return { db, store, fake, start, photo, extra }
}
function imageData(messages: Message[]) {
  return messages.flatMap((m) =>
    m.role === 'user' && Array.isArray(m.content) ? m.content.flatMap((b) => (b.type === 'image' ? [b.data] : [])) : [],
  )
}

test('Group replies and tool rounds see the same ordered images once per prompt, without exposing blobs to history', async (t) => {
  const { store, db, fake, start, photo, extra } = setup(t)
  const session = new ChatSession(store, start(true))
  installFixture(session)
  const seen: string[][] = []
  const actual = [extra, photo].map((url) => store.images.get(url.split('/').at(-1)!).body.toString('base64'))
  const read = t.mock.method(store.images, 'get')
  const images = [extra, photo]
  const preview = session.preview(vision, { type: 'ask', text: '', images })
  assert.deepEqual(
    preview.messages.flatMap((m) => m.images ?? []),
    images,
  )
  assert.ok(preview.tokens >= 3200)
  assert.equal(read.mock.callCount(), 0)
  fake.setResponses([
    (ctx) => {
      seen.push(imageData(ctx.messages))
      return say(fauxToolCall('fixture', {}), { stopReason: 'toolUse' })
    },
    (ctx) => {
      seen.push(imageData(ctx.messages))
      return say('answer')
    },
    (ctx) => {
      seen.push(imageData(ctx.messages))
      return say('second')
    },
  ])
  await session.ask(vision, '', undefined, images)
  assert.deepEqual(seen, [actual, actual, actual])
  assert.equal(read.mock.callCount(), 2)
  const chat = session.currentChat!
  assert.equal(store.timeline.page(chat)[0]?.content, '')
  assert.deepEqual(store.timeline.page(chat)[0]?.images, images)
  assert.deepEqual(session.history()[0]?.images, images)
  assert.doesNotMatch(JSON.stringify(store.transcript(chat)), /iVBORw0KGgo|base64/)
  assert.equal(db.prepare('SELECT count(*) n FROM message_images').get()?.n, 2)
  assert.equal(read.mock.callCount(), 2)
})
test('Regeneration, switching, copying and removing a branch only resolve images on its retained path', async (t) => {
  const { store, fake, start, photo, extra, db } = setup(t)
  const session = new ChatSession(store, start())
  fake.setResponses([say('first'), say('more'), say('alt')])
  await session.ask(vision, 'one', undefined, [photo])
  const first = session.currentChat!.leaf!
  await session.ask(vision, 'two', undefined, [extra])
  const last = session.currentChat!.leaf!
  const preview = (s: ChatSession) =>
    s.preview(vision, { type: 'ask', text: 'next' }).messages.flatMap((m) => m.images ?? [])
  assert.deepEqual(preview(session), [photo, extra])
  await session.generate(vision, { type: 'retry', id: first })
  assert.deepEqual(preview(session), [photo])
  const copy = await store.files.fork(session.currentChat!)
  assert.deepEqual(preview(new ChatSession(store, copy)), [photo])
  const original = store.switchTo(session.currentChat!, last).cursor
  assert.deepEqual(preview(new ChatSession(store, original)), [photo, extra])
  const [player] = store.timeline.page(original)
  const hidden = store.play.visibility(original, player!.id, true)
  assert.deepEqual(preview(new ChatSession(store, hidden)), [extra])
  const edited = store.edit(hidden, player!.id, '').cursor
  assert.deepEqual(store.timeline.page(edited)[0]?.images, [photo])
  await store.files.remove(edited, { mode: 'chat' })
  assert.equal(db.prepare('SELECT count(*) n FROM message_images').get()?.n, 1)
  assert.deepEqual(preview(new ChatSession(store, copy)), [photo])
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
})
test('Rejected or unsupported attachments never start an inference or save an empty question', async (t) => {
  const { store, start, photo, fake } = setup(t)
  const session = new ChatSession(store, start())
  const send = (url: string) => session.ask(vision, '', undefined, [url])
  for (const images of [
    [],
    Array(maxImages + 1).fill(photo),
    ['https://invalid.example/photo'],
    ['data:image/png;base64,a'],
  ])
    assert.equal(operation.safeParse({ type: 'ask', text: '', images }).success, false)
  await assert.rejects(send(`/api/images/${'a'.repeat(64)}`), { code: 'CHAT_IMAGE_NOT_FOUND' })
  await assert.rejects(send(store.images.add(Buffer.from('GIF89a'))), { code: 'CHAT_IMAGE_INVALID' })
  const large = Buffer.alloc(maxImageBytes + 1)
  large.set([255, 216, 255])
  await assert.rejects(send(store.images.add(large)), { code: 'CHAT_IMAGE_INVALID' })
  await assert.rejects(session.ask('deepseek/text', 'check', undefined, [photo]), { code: 'VISION_UNSUPPORTED' })
  assert.equal(fake.state.callCount, 0)
  assert.deepEqual(session.history(), [])
})
test('A local JSONL round trip retains pure image references, and budgeting drops old rounds before reading image data', async (t) => {
  const { store, start, photo, extra, fake } = setup(t)
  let chat = start()
  for (let i = 0; i < 15; i++)
    chat = store.play.append(chat, { kind: 'player', text: '', images: [i < 3 ? extra : photo] }).cursor
  const data = await new Response(exportHistory(store, chat, 'jsonl')).text()
  assert.doesNotMatch(data, /base64/)
  const copy = await store.files.create(1, { roster: { actors: [], muted: [] }, options: {}, history: data })
  const session = new ChatSession(store, copy)
  assert.equal(session.history().length, 15)
  const preview = session.preview(vision, { type: 'ask', text: 'hi' })
  assert.equal(preview.omittedMessages, 3)
  const read = t.mock.method(store.images, 'get')
  fake.setResponses([
    (ctx) => {
      assert.equal(imageData(ctx.messages).length, 12)
      assert.match(ctx.messages.map((m) => contentText(m.content)).join(' '), /hi/)
      return say('ok')
    },
  ])
  await session.ask(vision, 'hi')
  assert.equal(read.mock.callCount(), 1)
  assert.ok(photo.endsWith(read.mock.calls[0]!.arguments[0]))
})
test('Plugin images are local resources and disabled plugins lose their write capability', async (t) => {
  const { store, photo, fake, start } = setup(t)
  const plugins = new PluginHost(
    store,
    translator(() => 'zh'),
    () => [],
  )
  let save: ((data: Uint8Array) => string) | undefined
  await plugins.register({ apiVersion: 1, id: 'album', name: 'Album', version: '1' }, () => ({
    activate({ saveImage, hooks }) {
      save = saveImage
      hooks.transformInput(({ images, text }) => {
        assert.deepEqual(images, [photo])
        return text
      })
      hooks.transformReply(({ text }) => `${text}\n![photo](${saveImage(png)})`)
    },
  }))
  const active = await plugins.update('album', { enabled: true, values: {}, revision: 0 })
  const session = new ChatSession(store, start())
  fake.setResponses([say('image')])
  await session.ask(vision, '', undefined, [photo])
  const cursor = session.currentChat!
  const [question, answer] = store.timeline.page(cursor)
  assert.equal(answer?.content, `image\n![photo](${photo})`)
  assert.deepEqual(store.timeline.actionMessage(cursor, question!.id).images, [photo])
  await plugins.update('album', { enabled: false, values: {}, revision: active.revision })
  assert.throws(() => save!(png), { name: 'AbortError' })
  await plugins.close()
})
