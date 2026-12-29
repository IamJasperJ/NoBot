import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { type TestContext, test } from 'node:test'
import type { GeneratedRound } from '../shared/generated-images.ts'
import { ChatStore } from '../src/chats/store.ts'
import { initializeChatDatabase } from '../src/storage/schema.ts'

function fixture(t: TestContext) {
  const db = new DatabaseSync(':memory:')
  const store = new ChatStore(db)
  t.after(() => store.close())
  const actor = store.characters.create({ name: 'Robin' })
  const start = () => store.start(1, { actors: [actor.id], muted: [] })
  const url = store.images.add(Buffer.from('R0lGODlhAQABAAAAACwAAAAAAQABAAA=', 'base64'))
  const round: GeneratedRound = {
    value: 'Snow',
    options: { source: 'scene', overrides: { prefix: '', seed: '-1' } },
    result: { images: [url] },
  }
  return { db, store, start, round, images: store.generatedImages }
}

function entry(anchorId: number | null, messageId?: number) {
  return {
    id: randomUUID(),
    anchorId,
    ...(messageId && { messageId }),
    actionId: messageId ? 'illustrate' : 'generate',
    pluginId: 'image-generation',
    createdAt: Date.now(),
  }
}

test('Images stay at their original anchors after replies and schema upgrades without changing the transcript', (t) => {
  const { db, store, start, round, images } = fixture(t)
  const empty = start()
  assert.equal(empty.leaf, null)
  assert.equal(images.visible(empty, null), true)
  assert.equal(images.visible({ ...empty, worldId: 2 }, null), false)
  db.exec('DROP TABLE generated_images')
  initializeChatDatabase(db)
  const first = images.append(empty, entry(null), round)
  const a = store.play.append(empty, { kind: 'player', text: 'A' }).cursor
  const b = store.play.append(a, { kind: 'player', text: 'B' }).cursor
  const transcript = store.transcript(b)
  const standalone = images.append(a, entry(a.leaf), round)
  const illustration = images.append(a, entry(a.leaf, a.leaf!), round)
  initializeChatDatabase(db)
  assert.deepEqual(images.list(b), [first, standalone, illustration])
  assert.deepEqual(store.cursor(b.id), b)
  assert.deepEqual(store.transcript(b), transcript)
  assert.equal(store.timeline.page(b)[0]?.illustrations, undefined)
  assert.equal(db.prepare('SELECT count(*) n FROM message_images').get()?.n, 0)
  const remaining = store.remove(b, { mode: 'messages', ids: [a.leaf!] })!
  assert.deepEqual(images.list(remaining), [first])
  store.remove(remaining)
  assert.equal(db.prepare('SELECT count(*) n FROM generated_images').get()?.n, 0)
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
})

test('Only anchors in the selected branch are visible, including after a pending request switches branches', (t) => {
  const { store, start, images, round } = fixture(t)
  const a = store.play.append(start(), { kind: 'player', text: 'A' }).cursor
  const b = store.play.append(a, { kind: 'player', text: 'B' }).cursor
  const slot = entry(b.leaf, b.leaf!)
  const record = images.append(b, slot, round)
  const elsewhere = store.switchTo(b, a.leaf!, false).cursor
  assert.equal(images.visible(b, b.leaf), false)
  assert.deepEqual(images.list(elsewhere), [])
  assert.throws(() => images.append(b, slot, round), { code: 'MESSAGE_NOT_FOUND' })
  assert.throws(() => images.select(elsewhere, slot.id, 0), { code: 'MESSAGE_NOT_FOUND' })
  assert.throws(() => images.remove(elsewhere, slot.id), { code: 'MESSAGE_NOT_FOUND' })
  const back = store.switchTo(elsewhere, b.leaf!, false).cursor
  assert.deepEqual(images.list(back), [record])
  const hidden = store.play.visibility(back, b.leaf!, true)
  assert.equal(images.visible(hidden, b.leaf, b.leaf!), false)
  assert.deepEqual(images.list(hidden), [])
  assert.throws(() => images.append(hidden, slot, round), { code: 'MESSAGE_NOT_FOUND' })
  const comment = store.play.append(hidden, { kind: 'comment', text: 'Note' }).cursor
  assert.equal(images.visible(comment, comment.leaf), true)
  assert.equal(images.visible(comment, comment.leaf, comment.leaf!), false)
  assert.throws(() => images.append(comment, entry(comment.leaf, comment.leaf!), round), { code: 'MESSAGE_NOT_FOUND' })
  const standalone = images.append(comment, entry(comment.leaf), round)
  assert.deepEqual(images.list(comment), [standalone])
})

test('Image histories validate local files, reject unrelated entries and retain twelve selectable rounds', (t) => {
  const { store, start, images, round } = fixture(t)
  const a = store.play.append(start(), { kind: 'player', text: 'A' }).cursor
  const b = store.play.append(a, { kind: 'player', text: 'B' }).cursor
  const other = start()
  const slot = entry(a.leaf, a.leaf!)
  assert.throws(() => images.append(b, slot, { ...round, result: { images: ['https://example.org/img'] } }))
  assert.throws(() => images.append(b, slot, { ...round, result: { images: [`/api/images/${'a'.repeat(64)}`] } }), {
    code: 'CHAT_IMAGE_NOT_FOUND',
  })
  assert.deepEqual(images.list(b), [])
  for (let i = 0; i < 13; i++) images.append(b, slot, { ...round, value: String(i) })
  assert.equal(images.visible(other, a.leaf), false)
  assert.throws(() => images.append(other, slot, round), { code: 'MESSAGE_NOT_FOUND' })
  assert.throws(() => images.append(other, { ...slot, anchorId: null, messageId: undefined }, round), {
    code: 'CHAT_REVISION_CONFLICT',
  })
  assert.throws(() => images.append(b, { ...slot, id: randomUUID() }, round), { code: 'CHAT_REVISION_CONFLICT' })
  assert.throws(() => images.append(b, { ...slot, anchorId: b.leaf, messageId: b.leaf! }, round), {
    code: 'CHAT_REVISION_CONFLICT',
  })
  assert.throws(() => images.append(b, { ...slot, pluginId: 'different' }, round), { code: 'CHAT_REVISION_CONFLICT' })
  assert.throws(() => images.append(b, { ...slot, anchorId: b.leaf }, round), { code: 'MESSAGE_NOT_FOUND' })
  assert.throws(() => images.remove(other, slot.id), { code: 'CHAT_IMAGE_NOT_FOUND' })
  assert.throws(() => images.select(b, slot.id, 12), { code: 'CHAT_IMAGE_NOT_FOUND' })
  const [saved] = images.list(b)
  assert.equal(saved?.rounds.length, 12)
  assert.equal(saved?.rounds[0]?.value, '1')
  assert.equal(saved?.index, 11)
  assert.deepEqual(images.select(b, slot.id, 2), { ...saved, index: 2 })
  assert.equal(images.list(b)[0]?.index, 2)
  images.remove(b, slot.id)
  assert.deepEqual(images.list(b), [])
})

test('Forked images remap anchors and actors, keep selected rounds and share no mutable history', async (t) => {
  const { db, store, start, images, round } = fixture(t)
  const root = start()
  const opening = images.append(root, entry(null), round)
  const a = store.play.append(root, { kind: 'player', text: 'A' }).cursor
  const originalActor = store.participants.summary(a)[0]!.id
  const standalone = images.append(a, entry(a.leaf), round)
  const slot = entry(a.leaf, a.leaf!)
  images.append(a, slot, { ...round, options: { actor: originalActor } })
  images.append(a, slot, { ...round, value: 'Rain' })
  const attached = images.select(a, slot.id, 0)
  const b = store.play.append(a, { kind: 'player', text: 'Later' }).cursor
  images.append(b, entry(b.leaf), round)
  const fork = await store.files.fork(b, a.leaf!)
  const actor = store.participants.summary(fork)[0]!.id
  assert.notEqual(actor, originalActor)
  assert.notEqual(a.leaf, fork.leaf)
  const copied = images.list(fork)
  assert.equal(copied.length, 3)
  const [first, second, third] = copied
  assert.notEqual(first!.id, opening.id)
  assert.notEqual(second!.id, standalone.id)
  assert.notEqual(third!.id, attached.id)
  assert.deepEqual(first, { ...opening, id: first!.id })
  assert.deepEqual(second, { ...standalone, id: second!.id, anchorId: fork.leaf })
  assert.deepEqual(third, {
    ...attached,
    id: third!.id,
    anchorId: fork.leaf,
    messageId: fork.leaf,
    rounds: [
      { ...round, options: { actor } },
      { ...round, value: 'Rain' },
    ],
  })
  images.remove(fork, first!.id)
  images.append(fork, { ...slot, id: third!.id, anchorId: fork.leaf, messageId: fork.leaf! }, round)
  assert.equal(images.list(fork)[1]?.rounds.length, 3)
  assert.equal(images.list(b).length, 4)
  assert.deepEqual(images.list(b)[2], attached)
  store.remove(b)
  assert.equal(images.list(fork).length, 2)
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
})
