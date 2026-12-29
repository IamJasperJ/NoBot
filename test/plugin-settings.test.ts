import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { ChatStore } from '../src/chats/store.ts'
import { Conflict } from '../src/i18n/index.ts'

const initial = { revision: 0, enabled: false, values: {} }
const config = { enabled: true, values: { title: '次日', delay: 1.5, notify: false } }
const conflict = { name: Conflict.name, code: 'PLUGIN_SETTINGS_CONFLICT' }

test('Plugin settings default to disabled and each plugin owns its configuration and revision', (t) => {
  const db = new DatabaseSync(':memory:')
  const store = new ChatStore(db)
  t.after(() => store.close())
  const settings = store.pluginSettings
  assert.deepEqual(settings.read('alpha'), initial)
  assert.equal(db.prepare('SELECT 1 FROM plugin_settings').get(), undefined)
  assert.throws(() => settings.write('alpha', 1, config), conflict)
  assert.deepEqual(settings.write('alpha', 0, config), { ...config, revision: 1 })
  assert.deepEqual(settings.read('beta'), initial)
  const other = { enabled: true, values: { title: '此刻' } }
  assert.deepEqual(settings.write('beta', 0, other), { ...other, revision: 1 })
  const disabled = { ...config, enabled: false }
  assert.deepEqual(settings.write('alpha', 1, disabled), { ...disabled, revision: 2 })
  assert.deepEqual(settings.read('beta'), { ...other, revision: 1 })
  assert.throws(() => settings.write('beta', 1, { enabled: true, values: { size: NaN } }))
  assert.deepEqual(settings.read('beta'), { ...other, revision: 1 })
})

test('Two connections cannot overwrite a concurrent first save or a newer plugin revision', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'nobot-plugin-settings-'))
  const file = join(dir, 'nobot.sqlite')
  const db = new DatabaseSync(file)
  const original = new ChatStore(db)
  const stores = [original]
  t.after(() => {
    for (const store of stores) store.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const world = original.worlds.create('冬')
  db.exec('DROP TABLE plugin_settings')
  original.close()
  function open() {
    const store = new ChatStore(new DatabaseSync(file))
    stores.push(store)
    return store
  }
  const first = open()
  const second = open()
  const id = 'notes'
  const pending = second.pluginSettings.read(id)
  first.pluginSettings.write(id, 0, config)
  const change = { enabled: false, values: { draft: '记录' } }
  assert.throws(() => second.pluginSettings.write(id, pending.revision, change), conflict)
  assert.deepEqual(second.pluginSettings.read(id), { ...config, revision: 1 })
  second.pluginSettings.write(id, 1, change)
  assert.throws(() => first.pluginSettings.write(id, 1, config), conflict)
  first.close()
  second.close()
  const reopened = open()
  assert.deepEqual(reopened.worlds.get(world.id), world)
  assert.deepEqual(reopened.pluginSettings.read(id), { ...change, revision: 2 })
})

test('Plugin changes participate in the enclosing chat transaction', (t) => {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  t.after(() => store.close())
  assert.throws(
    () =>
      store.transaction(() => {
        store.pluginSettings.write('alpha', 0, config)
        throw new Error('cancelled')
      }),
    /cancelled/,
  )
  assert.deepEqual(store.pluginSettings.read('alpha'), initial)
})
