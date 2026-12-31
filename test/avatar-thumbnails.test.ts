import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import sharp from 'sharp'
import { avatarThumbnails } from '../src/characters/avatars.ts'
import { ChatStore } from '../src/chats/store.ts'
import { accountsFixture } from './accounts-fixture.ts'

test('Small avatar previews preserve transparency without replacing the portrait or sharing account assets', async (t) => {
  const { service, admin, member } = await accountsFixture(t)
  try {
    const pixels = randomBytes(800 * 600 * 4)
    const source = await sharp(pixels, { raw: { width: 800, height: 600, channels: 4 } })
      .png()
      .toBuffer()
    const response = await admin.raw('/images', 'POST', source, { 'content-type': 'image/png' })
    assert.equal(response.status, 201)
    const { url } = (await response.json()) as { url: string }
    const path = url.slice(4)
    const preview = await admin.raw(`${path}/avatar`)
    assert.equal(preview.status, 200)
    assert.equal(preview.headers.get('content-type'), 'image/webp')
    assert.match(preview.headers.get('cache-control') ?? '', /private.*immutable/)
    assert.match(preview.headers.get('vary') ?? '', /cookie/i)
    const compressed = Buffer.from(await preview.arrayBuffer())
    const { width, height, hasAlpha } = await sharp(compressed).metadata()
    assert.deepEqual({ width, height, hasAlpha }, { width: 160, height: 160, hasAlpha: true })
    assert.ok(compressed.length < source.length / 10)
    const full = await admin.raw(path)
    assert.match(full.headers.get('cache-control') ?? '', /no-store/)
    assert.deepEqual(Buffer.from(await full.arrayBuffer()), source)
    assert.equal((await member.raw(`${path}/avatar`)).status, 400)
    assert.equal(
      (await member.raw(`${path}/avatar`, 'GET', undefined, { 'x-nobot-session': admin.session.id })).status,
      401,
    )
  } finally {
    await service.close()
  }
})

test('Repeated avatar requests share conversion and failed decodes do not block other portraits', async (t) => {
  const db = new DatabaseSync(':memory:')
  const store = new ChatStore(db)
  t.after(() => store.close())
  const render = avatarThumbnails(store)
  const bad = store.images.add(Buffer.from('GIF89a')).split('/').at(-1)!
  await assert.rejects(render(bad), { code: 'AVATAR_PREVIEW_FAILED' })
  const source = await sharp({ create: { width: 320, height: 240, channels: 3, background: '#135399' } })
    .jpeg()
    .toBuffer()
  const id = store.images.add(source).split('/').at(-1)!
  const once = render(id)
  assert.equal(render(id), once)
  const data = await once
  assert.equal(await render(id), data)
  assert.equal((await sharp(data).metadata()).format, 'webp')
  db.exec('UPDATE media_lifetime SET touched=1')
  const preview = await store.storage.preview()
  await store.storage.cleanup(preview.ticket)
  await assert.rejects(render(id), { code: 'AVATAR_NOT_FOUND' })
})
