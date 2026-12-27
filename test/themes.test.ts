import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { type TestContext, test } from 'node:test'
import { cssLimit, themeRecord } from '../shared/themes.ts'
import { ChatStore } from '../src/chats/store.ts'
import { createWorkspace } from '../src/server/workspace.ts'
import { initializeChatDatabase } from '../src/storage/schema.ts'
import { restoreSnapshot } from '../src/storage/snapshot.ts'

const theme = { name: '月色', css: '\n:root { --page: #123; }\n', colorScheme: 'dark' } as const

function setup(t: TestContext) {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  const service = createWorkspace(store)
  t.after(() => service.close())
  function request(method = 'GET', path = '', body?: unknown) {
    return service.app.request(`http://localhost/api/themes${path}`, {
      method,
      headers: { 'x-nobot': '1', 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  }
  return { request, store }
}

test('Theme catalog lists metadata only and never selects a theme for another browser', async (t) => {
  const { request, store } = setup(t)
  const before = store.preferences.read()
  assert.deepEqual(await (await request()).json(), [])
  const created = await request('POST', '', { ...theme, name: '  月色  ' })
  assert.equal(created.status, 201)
  const record = themeRecord.parse(await created.json())
  const { id, updatedAt } = record
  assert.deepEqual(record, { ...theme, id, revision: 1, updatedAt })
  const path = `/${id}`
  assert.deepEqual(await (await request()).json(), [{ id, name: theme.name, revision: 1, updatedAt }])
  const other = { name: 'Paper', colorScheme: 'light', css: ':root { color: black }' }
  assert.equal((await request('POST', '', other)).status, 201)
  assert.equal((await request('POST', '', { ...other, name: ' paper ' })).status, 409)
  assert.equal((await request('PUT', path, { ...other, revision: 1 })).status, 409)
  assert.deepEqual(await (await request('GET', path)).json(), record)
  const change = { ...other, name: '白昼' }
  const updated = themeRecord.parse(await (await request('PUT', path, { ...change, revision: 1 })).json())
  assert.ok(updated.updatedAt > updatedAt)
  assert.deepEqual(updated, { ...change, id, revision: 2, updatedAt: updated.updatedAt })
  assert.equal((await request('PUT', path, { ...theme, revision: 1 })).status, 409)
  assert.equal((await request('DELETE', path, { revision: 1 })).status, 409)
  assert.deepEqual(await (await request('GET', path)).json(), updated)
  assert.deepEqual(await (await request('DELETE', path, { revision: 2 })).json(), { ok: true })
  assert.equal((await request('GET', path)).status, 400)
  assert.equal(store.themes.list().length, 1)
  assert.deepEqual(store.preferences.read(), before)
})

test('Theme bodies, identifiers and revisions are strict and conflicts use the configured language', async (t) => {
  const { request, store } = setup(t)
  for (const invalid of [
    { name: ' ' },
    { name: 'a\nb' },
    { name: 'x'.repeat(81) },
    { css: 'x'.repeat(cssLimit + 1) },
    { css: 'foo\0bar' },
    { colorScheme: 'auto' },
    { assetPath: 'image.png' },
    { active: true },
    { revision: 1 },
  ])
    assert.equal((await request('POST', '', { ...theme, ...invalid })).status, 400)
  assert.equal((await request('GET', '/invalid')).status, 400)
  const css = '月'.repeat(cssLimit)
  const result = await request('POST', '', { ...theme, css })
  assert.equal(result.status, 201)
  const saved = themeRecord.parse(await result.json())
  assert.equal(saved.css, css)
  assert.equal((await request('PUT', `/${saved.id}`, theme)).status, 400)
  assert.equal((await request('DELETE', `/${saved.id}`, { revision: 0 })).status, 400)
  const duplicate = () => request('POST', '', theme)
  assert.match(await (await duplicate()).text(), /同名主题/)
  store.preferences.update({ language: 'en' })
  assert.match(await (await duplicate()).text(), /theme with this name/)
})

test('Existing chat libraries gain the same theme table as fresh snapshots without changing other databases', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'nobot-themes-'))
  const file = join(dir, 'nobot.sqlite')
  const db = new DatabaseSync(file)
  const original = new ChatStore(db)
  const stores = [original]
  t.after(() => {
    for (const store of stores) store.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const world = original.worlds.create('冬')
  db.exec('DROP TABLE themes; PRAGMA journal_mode=DELETE')
  original.close()
  // Validate snapshots against the current schema without adding missing tables to the source.
  const unchanged = readFileSync(file)
  await assert.rejects(restoreSnapshot(file, join(dir, 'old')), { code: 'SNAPSHOT_INVALID' })
  assert.deepEqual(readFileSync(file), unchanged)
  const store = new ChatStore(new DatabaseSync(file))
  stores.push(store)
  assert.deepEqual(store.worlds.get(world.id), world)
  assert.deepEqual(store.themes.list(), [])
  const saved = store.themes.create(theme)
  const snapshot = await store.saveSnapshot(join(dir, 'snapshot'))
  const restored = new ChatStore(new DatabaseSync(await restoreSnapshot(snapshot, join(dir, 'restored'))))
  stores.push(restored)
  assert.deepEqual(restored.themes.get(saved.id), saved)
  const unrelated = new DatabaseSync(':memory:')
  t.after(() => unrelated.close())
  unrelated.exec('CREATE TABLE oauth(token TEXT)')
  initializeChatDatabase(unrelated)
  assert.equal(unrelated.prepare("SELECT 1 FROM sqlite_schema WHERE name='themes'").get(), undefined)
})
