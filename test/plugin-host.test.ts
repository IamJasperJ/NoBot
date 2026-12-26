import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { type PluginValues, type PluginView, pluginManifest } from '../shared/plugins.ts'
import { ChatStore } from '../src/chats/store.ts'
import { createApp } from '../src/server/app.ts'

const manifest = pluginManifest.parse({
  apiVersion: 1,
  id: 'example',
  name: 'Example',
  version: '1.0.0',
  settings: [{ key: 'prefix', label: 'Prefix', type: 'text', default: 'default' }],
})
const input = { worldId: 1, chatId: null, preview: false, text: 'hello' }
const url = 'http://localhost/api/plugins'

function fixture(file = ':memory:') {
  const service = createApp(new ChatStore(new DatabaseSync(file)))
  const { app, plugins, store } = service
  const signals: AbortSignal[] = []
  let loads = 0
  function register() {
    return plugins.register(manifest, async () => {
      loads++
      return {
        activate({ hooks, config, signal }) {
          signals.push(signal)
          const prefix = String(config.prefix)
          hooks.transformInput(({ text }) => `${prefix} ${text}`)
          hooks.registerMacro('example.prefix', () => prefix)
          if (prefix === 'broken') throw new Error('private-plugin-error')
          if (prefix === 'conflict') hooks.registerMacro('occupied', () => 'wrong')
        },
      }
    })
  }
  async function list() {
    const response = await app.request(url)
    assert.equal(response.status, 200)
    return (await response.json()) as PluginView[]
  }
  async function save(revision: number, enabled: boolean, values: PluginValues, status = 200) {
    const response = await app.request(`${url}/example`, {
      method: 'PUT',
      headers: { 'x-nobot': '1', 'content-type': 'application/json' },
      body: JSON.stringify({ revision, enabled, values }),
    })
    assert.equal(response.status, status)
    const body: unknown = await response.json()
    assert.doesNotMatch(JSON.stringify(body), /private-plugin-error/)
    return body
  }
  const read = () => store.hooks.snapshot().input(input)
  return { service, signals, loads: () => loads, register, list, save, read }
}

test('Disabled plugins expose settings without loading code and only valid changes replace active hooks', async (t) => {
  const { service, signals, loads, register, list, save, read } = fixture()
  t.after(() => service.close())
  await register()
  await assert.rejects(register(), { code: 'PLUGIN_DUPLICATE' })
  const initial = { ...manifest, revision: 0, enabled: false, active: false, values: { prefix: 'default' } }
  assert.deepEqual(await list(), [initial])
  await save(0, true, { prefix: false }, 400)
  await save(0, true, { unknown: 'x' }, 400)
  const saved = { ...initial, revision: 1, values: { prefix: 'first' } }
  assert.deepEqual(await save(0, false, saved.values), saved)
  assert.equal(loads(), 0)
  assert.equal(read(), 'hello')

  const active = { ...saved, revision: 2, enabled: true, active: true }
  assert.deepEqual(await save(1, true, saved.values), active)
  assert.equal(read(), 'first hello')
  const previous = service.store.hooks.snapshot()
  await save(1, false, {}, 409)
  assert.deepEqual(await list(), [active])
  assert.equal(signals[0]?.aborted, false)

  const updated = { ...active, revision: 3, values: { prefix: 'second' } }
  assert.deepEqual(await save(2, true, updated.values), updated)
  assert.equal(previous.input(input), 'first hello')
  assert.equal(read(), 'second hello')
  assert.equal(signals[0]?.aborted, true)
  assert.equal(signals[1]?.aborted, false)
  const disabled = { ...updated, revision: 4, enabled: false, active: false }
  assert.deepEqual(await save(3, false, updated.values), disabled)
  assert.equal(signals[1]?.aborted, true)
  assert.equal(read(), 'hello')
  assert.equal(service.store.hooks.snapshot().macros(input)?.('example.prefix', []), undefined)
})

test('Activation errors and hook conflicts preserve the old instance and unrelated registrations', async (t) => {
  const { service, signals, register, list, save, read } = fixture()
  t.after(() => service.close())
  service.store.hooks.registerMacro('occupied', () => 'original')
  await register()
  const original = await save(0, true, { prefix: 'working' })
  for (const prefix of ['broken', 'conflict']) {
    await save(1, true, { prefix }, 400)
    assert.deepEqual(await list(), [original])
    assert.equal(read(), 'working hello')
    const macro = service.store.hooks.snapshot().macros(input)
    assert.equal(macro?.('example.prefix', []), 'working')
    assert.equal(macro?.('occupied', []), 'original')
    assert.equal(signals[0]?.aborted, false)
    assert.equal(signals.at(-1)?.aborted, true)
  }
  await save(1, false, { prefix: 'working' })
  assert.equal(read(), 'hello')
  assert.equal(service.store.hooks.snapshot().macros(input)?.('occupied', []), 'original')
})

test('A startup failure keeps the saved settings editable and hides private error details', async (t) => {
  const { service, register, list, save, read } = fixture()
  t.after(() => service.close())
  const saved = service.store.pluginSettings.write(manifest.id, 0, { enabled: true, values: { prefix: 'broken' } })
  await register()
  const [failed] = await list()
  assert.ok(failed?.error)
  assert.doesNotMatch(failed.error, /private-plugin-error/)
  assert.deepEqual(failed, { ...manifest, ...saved, active: false, error: failed.error })
  assert.equal(read(), 'hello')
  const values = { prefix: 'fixed' }
  await save(saved.revision, true, values)
  assert.deepEqual(await list(), [{ ...manifest, values, enabled: true, active: true, revision: 2 }])
  assert.equal(read(), 'fixed hello')
})

test('A new host restores enabled plugins from disk and leaves disabled plugins unloaded', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'nobot-plugin-host-'))
  const file = join(dir, 'nobot.sqlite')
  let host = fixture(file)
  t.after(async () => {
    await host.service.close()
    rmSync(dir, { recursive: true, force: true })
  })
  await host.register()
  const values = { prefix: 'saved' }
  const active = await host.save(0, true, values)
  await host.service.close()
  assert.equal(host.signals[0]?.aborted, true)
  host = fixture(file)
  await host.register()
  assert.deepEqual(await host.list(), [active])
  assert.equal(host.read(), 'saved hello')
  const disabled = await host.save(1, false, values)
  await host.service.close()
  host = fixture(file)
  await host.register()
  assert.deepEqual(await host.list(), [disabled])
  assert.equal(host.loads(), 0)
  assert.equal(host.read(), 'hello')
})
