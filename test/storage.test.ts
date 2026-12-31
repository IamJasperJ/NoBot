import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { type TestContext, test } from 'node:test'
import type { StorageCleanup, StoragePreview } from '../shared/storage.ts'
import { galleryWriter } from '../src/chats/illustrations.ts'
import { ChatStore } from '../src/chats/store.ts'
import { createWorkspace } from '../src/server/workspace.ts'

const photo = (byte: number) => Buffer.from([255, 216, 255, 219, byte, 255, 217])
const clip = (name: string) => Buffer.from(`ID3 sample audio ${name}`)
const key = (url: string) => url.split('/').at(-1)!
function setup(t: TestContext, disk = false) {
  const root = disk ? mkdtempSync(join(tmpdir(), 'nobot-storage-')) : undefined
  const db = new DatabaseSync(root ? join(root, 'app.sqlite') : ':memory:')
  const store = new ChatStore(db)
  const service = createWorkspace(store)
  t.after(async () => {
    await service.close()
    if (root) rmSync(root, { recursive: true, force: true })
  })
  const url = 'http://localhost/api'
  const inspect = async () => {
    const response = await service.app.request(`${url}/storage`)
    assert.equal(response.status, 200)
    return response.json() as Promise<StoragePreview>
  }
  const cleanup = async (ticket: string, status = 200) => {
    const response = await service.app.request(`${url}/storage`, {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ticket }),
    })
    assert.equal(response.status, status)
    return response.json() as Promise<StorageCleanup>
  }
  const age = () => db.exec('UPDATE media_lifetime SET touched=1 WHERE touched IS NOT NULL')
  return { db, store, inspect, cleanup, age, service }
}

test('A private preview protects both hidden and archived media, raw URLs and alternate branches', async (t) => {
  const { db, store, inspect, cleanup, age } = setup(t, true)
  const fresh = (i: number) => store.images.add(photo(i))
  const avatar = fresh(0)
  const actor = store.characters.create({ name: 'Reader', avatar })
  const inline = fresh(1)
  const file = fresh(2)
  const pic = fresh(3)
  const unused = fresh(4)
  const hiddenClip = store.clips.add(clip('sound'), 'audio')!
  const unusedClip = store.clips.add(clip('unused'), 'audio')!
  const chat = store.start(1, { actors: [actor.id], muted: [] }, {})
  const player = store.play.append(chat, {
    kind: 'player',
    text: `![scene](${inline})`,
    images: [pic],
    files: [{ name: 'read.txt', text: file }],
  }).cursor
  const hidden = store.play.visibility(player, player.leaf!, true)
  const alternate = store.play.append(hidden, { kind: 'player', text: 'Other path', images: [fresh(5)] }).cursor
  galleryWriter(db)(alternate.leaf!, { urls: [hiddenClip], index: 0 })
  const first = store.switchTo(alternate, hidden.leaf!, false).cursor
  db.prepare('INSERT INTO themes VALUES(?,?,?,?,?,?)').run(
    't',
    'Theme',
    `body { background: url("${fresh(6)}") }`,
    'dark',
    1,
    1,
  )
  const distinct = fresh(7)
  db.prepare("INSERT INTO plugin_settings VALUES('demo',1,?)").run(JSON.stringify({ values: { art: distinct } }))
  age()
  const prior = await inspect()
  assert.equal(prior.files.bytes, Buffer.byteLength(file))
  assert.equal(prior.messages.count, 2)
  assert.equal(prior.chats.length, 1)
  assert.equal(prior.chats[0]?.id, chat.id)
  assert.equal(prior.chats[0]?.bytes, prior.messages.bytes)
  assert.equal(prior.reclaimable.images.count, 1)
  assert.equal(prior.reclaimable.clips.count, 1)
  store.remove(first)
  const version = store.versions(1)[0]!
  const current = await inspect()
  assert.ok(current.versions.bytes > 0)
  assert.equal(current.chats.length, 0)
  assert.ok(current.snapshots.some((v) => v.id === version.id && v.bytes > 0))
  assert.equal(current.messages.count, 0)
  assert.deepEqual(current.reclaimable, prior.reclaimable)
  assert.deepEqual(await cleanup(current.ticket), current.reclaimable)
  assert.throws(() => store.images.get(key(unused)), { code: 'AVATAR_NOT_FOUND' })
  assert.equal(store.clips.open('audio', key(unusedClip)), undefined)
  assert.ok(store.clips.open('audio', key(hiddenClip)))
  for (const image of [avatar, inline, file, pic, distinct]) assert.ok(store.images.get(key(image)))
  const restored = await store.files.restore({ version: version.id, world: 1, title: 'Recovered' })
  assert.equal(store.timeline.page(restored)[0]!.excluded, true)
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
})

test('Confirmation is scoped, short-lived, single-use and checks identities again before any deletion', async (t) => {
  const { db, store, inspect, cleanup, age } = setup(t)
  const other = setup(t)
  const a = store.images.add(photo(1))
  const b = store.images.add(photo(2))
  store.images.add(photo(3))
  store.characters.create({ name: 'Guide', avatar: a })
  age()
  const before = db.prepare('SELECT total_changes() n').get()!.n
  const first = await inspect()
  assert.equal(first.reclaimable.images.count, 2)
  assert.equal(before, db.prepare('SELECT total_changes() n').get()!.n)
  await other.cleanup(first.ticket, 409)
  db.prepare('UPDATE characters SET avatar=?').run(b)
  await cleanup(first.ticket, 409)
  assert.deepEqual((await inspect()).images, first.images)
  const old = await inspect()
  store.images.add(photo(3))
  await cleanup(old.ticket, 409)
  const next = await inspect()
  assert.equal(next.protectedRecent.count, 1)
  assert.equal(next.reclaimable.images.count, 1)
  const latest = await inspect()
  await cleanup(next.ticket, 409)
  await cleanup(latest.ticket)
  await cleanup(latest.ticket, 409)
  const timeout = await inspect()
  const future = Date.now() + 11 * 60000
  t.mock.method(Date, 'now', () => future)
  await cleanup(timeout.ticket, 409)
})

test('Older assets of unknown provenance, plugin saves, wallpapers and independent draft uploads stay protected', async (t) => {
  const { store, db, age, inspect, service } = setup(t)
  const legacy = store.images.add(photo(1))
  db.exec('DELETE FROM media_lifetime')
  assert.equal(store.images.add(photo(1)), legacy)
  store.images.add(photo(2), true)
  const chat = store.start(1, { actors: [], muted: [] })
  const draft = async () => {
    const response = await service.app.request(`http://localhost/api/images?purpose=draft&chat=${chat.id}`, {
      method: 'POST',
      body: new Uint8Array(photo(3)),
    })
    assert.equal(response.status, 201)
    return response.json() as Promise<{ url: string; ticket: string }>
  }
  const one = await draft(),
    two = await draft()
  assert.equal(one.url, two.url)
  assert.notEqual(one.ticket, two.ticket)
  const wallpaper = store.images.add(photo(4))
  store.mediaHolds.wallpaper(key(wallpaper))
  age()
  assert.equal((await inspect()).reclaimable.images.count, 0)
  store.mediaHolds.release(one.ticket)
  age()
  assert.equal((await inspect()).reclaimable.images.count, 0)
  store.mediaHolds.release(two.ticket)
  assert.equal((await inspect()).protectedRecent.count, 1)
  age()
  const result = await inspect()
  assert.equal(result.protectedUnknown.count, 3)
  assert.equal(result.reclaimable.images.count, 1)
})

test('Adjacent bare image IDs stay live and swapping same-size candidates invalidates a preview', async (t) => {
  const { store, db, age, inspect, cleanup } = setup(t)
  const [a, b, c] = ([1, 2, 3] as const).map((i) => key(store.images.add(photo(i))))
  const save = (id: string) =>
    db
      .prepare(`INSERT OR REPLACE INTO plugin_settings VALUES('demo',1,?)`)
      .run(JSON.stringify({ values: { raw: `${'a'.repeat(65536)}f${id}${b}f` } }))
  save(a!)
  age()
  const first = await inspect()
  assert.equal(first.reclaimable.images.count, 1)
  save(c!)
  await cleanup(first.ticket, 409)
  const next = await inspect()
  assert.deepEqual(first.reclaimable, next.reclaimable)
  await cleanup(next.ticket)
  assert.ok(store.images.get(c!))
  assert.ok(store.images.get(b!))
  assert.throws(() => store.images.get(a!), { code: 'AVATAR_NOT_FOUND' })
})

test('Deleting a chat releases exactly its uploaded drafts in the same transaction and restarts grace', async (t) => {
  const { db, store, age, inspect, service } = setup(t, true)
  const start = () => store.start(1, { actors: [], muted: [] })
  const removed = start(),
    kept = start()
  const upload = (chat: number, image: number) =>
    service.app.request(`http://localhost/api/images?purpose=draft&chat=${chat}`, {
      method: 'POST',
      body: new Uint8Array(photo(image)),
    })
  const holds = () => db.prepare('SELECT COUNT(*) n FROM draft_images').get()!.n
  const old = store.images.add(photo(9))
  db.prepare("INSERT INTO draft_images(ticket,image_id) VALUES('old',?)").run(key(old))
  for (const id of [removed.id, removed.id, kept.id]) assert.equal((await upload(id, 1)).status, 201)
  assert.equal((await upload(removed.id, 2)).status, 201)
  age()
  assert.equal(holds(), 5)
  assert.throws(
    () =>
      store.transaction(() => {
        store.remove(removed)
        assert.equal(holds(), 2)
        throw new Error('Rollback')
      }),
    /Rollback/,
  )
  assert.equal(holds(), 5)
  await store.files.remove(removed, { mode: 'chat' })
  assert.equal(holds(), 2)
  assert.equal((await upload(removed.id, 3)).status, 400)
  const current = await inspect()
  assert.equal(current.images.count, 3)
  assert.equal(current.protectedRecent.count, 2)
  age()
  assert.equal((await inspect()).reclaimable.images.count, 1)
  await store.files.remove(kept, { mode: 'chat' })
  age()
  assert.equal(holds(), 1)
  assert.equal((await inspect()).reclaimable.images.count, 2)
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
})

test('Cleanup scans before the write lock and never computes the overview a second time', async (t) => {
  const { db, store, age, inspect } = setup(t)
  store.images.add(photo(1))
  age()
  const prepared = t.mock.method(db, 'prepare')
  const commands = t.mock.method(db, 'exec')
  const sql = () => prepared.mock.calls.map((call) => String(call.arguments[0]))
  const preview = await inspect()
  assert.ok(sql().some((query) => query.includes('GROUP BY m.chat_id')))
  prepared.mock.resetCalls()
  commands.mock.resetCalls()
  let beforeLock = 0
  const result = await store.storage.cleanup(preview.ticket, () => {
    assert.equal(db.isTransaction, false)
    assert.equal(store.storage.writing, false)
    beforeLock = sql().length
    return true
  })
  assert.deepEqual(result, preview.reclaimable)
  assert.ok(beforeLock > 0)
  assert.ok(sql().every((query) => !/GROUP BY m.chat_id|nobot_files|FROM chat_versions v/.test(query)))
  assert.ok(
    sql()
      .slice(beforeLock)
      .every((query) => /^(SELECT total_changes|DELETE FROM)/.test(query)),
  )
  assert.deepEqual(
    commands.mock.calls.map((call) => call.arguments[0]),
    ['BEGIN', 'ROLLBACK', 'BEGIN IMMEDIATE', 'COMMIT'],
  )
  assert.equal(store.storage.writing, false)
})

test('A new reference committed after the scan cancels cleanup before deletion', async (t) => {
  const { db, store, age, inspect } = setup(t, true)
  const image = store.images.add(photo(1))
  const other = store.images.add(photo(2))
  age()
  const preview = await inspect()
  assert.equal(preview.reclaimable.images.count, 2)
  let committed = false
  await assert.rejects(
    store.storage.cleanup(preview.ticket, () => {
      store.mediaHolds.wallpaper(key(image))
      committed = true
      return true
    }),
    { code: 'STORAGE_CHANGED' },
  )
  assert.ok(committed)
  assert.equal(store.storage.writing, false)
  assert.equal(db.isTransaction, false)
  assert.ok(store.images.get(key(image)))
  assert.ok(store.images.get(key(other)))
  const fresh = await inspect()
  assert.equal(fresh.reclaimable.images.count, 1)
  await assert.rejects(
    store.storage.cleanup(fresh.ticket, () => false),
    { code: 'STORAGE_BUSY' },
  )
  assert.ok(store.images.get(key(other)))
})
