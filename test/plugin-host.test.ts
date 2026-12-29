import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { type PluginValues, type PluginView, pluginManifest, pluginPanel, presetRunnerId } from '../shared/plugins.ts'
import { ChatStore } from '../src/chats/store.ts'
import { PluginHost } from '../src/plugins/host.ts'
import type { PluginContext } from '../src/plugins/instance.ts'
import { registerScripts } from '../src/plugins/scripts.ts'
import { createWorkspace } from '../src/server/workspace.ts'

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
  const service = createWorkspace(new ChatStore(new DatabaseSync(file)))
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
test('Panel registration normalizes legacy options and rejects conflicting or unknown presentations', () => {
  const options = { title: 'Sheet', html: '<div></div>' }
  for (const presentation of ['panel', 'floating', 'headless']) {
    const registered = pluginPanel.parse({ ...options, presentation })
    assert.equal(registered.presentation, presentation)
    assert.ok(!('floating' in registered))
  }
  assert.equal(pluginPanel.parse({ ...options, floating: false }).presentation, 'panel')
  assert.equal(pluginPanel.safeParse({ ...options, presentation: 'drawer' }).success, false)
  assert.equal(pluginPanel.safeParse({ ...options, presentation: 'headless', floating: true }).success, false)
  assert.equal(pluginPanel.safeParse({ ...options, presentation: 'floating', floating: false }).success, false)
  assert.equal(pluginPanel.safeParse({ title: 'Empty', presentation: 'headless' }).success, false)
})

test('Headless entries and automatic preset panels use the same restricted catalog', async (t) => {
  const { service } = fixture()
  t.after(() => service.close())
  const { plugins } = service
  await plugins.register({ ...manifest, assets: ['task.js'] }, () => ({
    activate({ panel }) {
      panel({ presentation: 'headless', title: 'Task', entry: 'task.js', events: ['editor.input'] })
    },
    panelScript: () => 'window.privateTask = true',
  }))
  const task = await plugins.update(manifest.id, { revision: 0, enabled: true, values: {} })
  assert.equal(task.panel?.presentation, 'headless')
  assert.match(plugins.panel(manifest.id, task.revision), /privateTask/)
  assert.doesNotMatch(JSON.stringify(task), /privateTask/)
  await registerScripts(plugins)
  const preset = await plugins.update(presetRunnerId, { revision: 0, enabled: true, values: {} })
  assert.equal(preset.panel?.presentation, 'floating')
  assert.equal(preset.panel.start, 'preset')
})

test('Only successfully activated panels with declared settings are published', async (t) => {
  const { service } = fixture()
  t.after(() => service.close())
  const { plugins } = service
  const panel = { title: 'Palette', html: '<p>Example</p>', fields: ['prefix'] }
  await plugins.register(manifest, async () => ({
    activate(ctx) {
      const mode = ctx.config.prefix
      if (mode === 'unknown') ctx.panel({ ...panel, fields: ['missing'] })
      else if (mode === 'oversize') ctx.panel({ ...panel, html: 'a'.repeat(512 * 1024 + 1) })
      else {
        ctx.panel(panel)
        if (mode === 'duplicate') ctx.panel(panel)
      }
    },
  }))
  const save = (revision: number, prefix: string) =>
    plugins.update(manifest.id, { enabled: true, revision, values: { prefix } })
  assert.throws(() => plugins.panel(manifest.id, 0))
  assert.deepEqual((await save(0, 'good')).panel, { title: panel.title, fields: panel.fields, presentation: 'panel' })
  for (const mode of ['unknown', 'oversize', 'duplicate']) {
    await assert.rejects(save(1, mode))
    assert.equal(plugins.panel(manifest.id, 1), panel.html)
  }
  await save(1, 'updated')
  assert.throws(() => plugins.panel(manifest.id, 1), { code: 'PLUGIN_SETTINGS_CONFLICT' })
})

test('Plugin secrets stay in auth storage, never echo in views, and clear when bound URL changes', async (t) => {
  const { service } = fixture()
  t.after(() => service.close())
  const { plugins } = service
  let seen: string | undefined
  await plugins.register(
    {
      apiVersion: 1,
      id: 'vault',
      name: 'Vault',
      version: '1.0.0',
      settings: [
        { key: 'baseUrl', type: 'text', label: 'URL', default: 'https://a.example/v1' },
        { key: 'apiKey', type: 'secret', label: 'Key', urlKey: 'baseUrl' },
      ],
    },
    () => ({
      activate({ secret }) {
        seen = secret('apiKey')
      },
    }),
  )
  const first = await plugins.update('vault', {
    enabled: true,
    revision: 0,
    values: { baseUrl: 'https://a.example/v1' },
    secrets: { apiKey: 'sk-123456' },
  })
  assert.equal(seen, 'sk-123456')
  assert.deepEqual(first.secrets, ['apiKey'])
  assert.doesNotMatch(JSON.stringify(first), /sk-123456/)

  const changedUrl = await plugins.update('vault', {
    enabled: true,
    revision: 1,
    values: { baseUrl: 'https://b.example/v1' },
  })
  assert.equal(seen, undefined)
  assert.equal(changedUrl.secrets, undefined)
})

test('A competing revision rolls back a candidate without publishing hooks or replacing its saved secret', async (t) => {
  const { service, read } = fixture()
  t.after(() => service.close())
  const { plugins, store } = service
  const id = 'competing'
  const secret = () => store.pluginSettings.secrets(id, new Map([['key', undefined]])).get('key')
  const ready = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  const aborted: AbortSignal[] = []
  await plugins.register(
    { apiVersion: 1, id, name: id, version: '1', settings: [{ key: 'key', label: 'Key', type: 'secret' }] },
    () => ({
      async activate(context) {
        aborted.push(context.signal)
        context.hooks.transformInput(() => context.secret('key'))
        context.panel({ title: 'Test', html: '<p>Example</p>' })
        if (aborted.length === 2) {
          ready.resolve()
          await finish.promise
        }
      },
    }),
  )
  const save = (revision: number, key: string) =>
    plugins.update(id, { enabled: true, values: {}, revision, secrets: { key } })
  await save(0, 'old')
  const panel = plugins.surface(id, 1)
  const pending = save(1, 'candidate')
  await ready.promise
  assert.equal(read(), 'old')
  assert.equal(secret(), 'old')
  store.pluginSettings.write(id, 1, { enabled: true, values: {} })
  finish.resolve()
  await assert.rejects(pending, { code: 'PLUGIN_SETTINGS_CONFLICT' })
  assert.equal(secret(), 'old')
  assert.equal(read(), 'old')
  assert.equal(panel.signal.aborted, false)
  assert.deepEqual(
    aborted.map((a) => a.aborted),
    [false, true],
  )
})

test('Retired panels lose access immediately while in-flight hooks keep the original secret', async (t) => {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  const pending = Promise.withResolvers<void>()
  const host = new PluginHost(
    store,
    () => '',
    () => [pending.promise],
  )
  t.after(async () => {
    pending.resolve()
    await host.close()
    store.close()
  })
  const id = 'rotation'
  const instances: PluginContext[] = []
  await host.register(
    { apiVersion: 1, id, name: id, version: '1', settings: [{ key: 'key', label: 'Key', type: 'secret' }] },
    () => ({
      activate(context) {
        instances.push(context)
        context.panel({ title: 'Panel', html: '<p>ready</p>' })
      },
    }),
  )
  await host.update(id, { enabled: true, revision: 0, values: {}, secrets: { key: 'one' } })
  const { signal } = host.surface(id, 1)
  await host.update(id, { enabled: true, revision: 1, values: {}, secrets: { key: 'two' } })
  assert.equal(signal.aborted, true)
  assert.equal(instances[0]!.signal.aborted, false)
  assert.equal(instances[0]!.secret('key'), 'one')
  assert.equal(instances[1]!.secret('key'), 'two')
  assert.throws(() => instances[0]!.panel({ title: 'Late', html: 'no' }))
  pending.resolve()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(instances[0]!.signal.aborted, true)
  assert.equal(instances[0]!.secret('key'), undefined)
})

test('Equal-priority observers and filters retain registration order after replacement and rollback', async (t) => {
  const { service, read } = fixture()
  t.after(() => service.close())
  const { store, plugins } = service
  const events: string[] = []
  const save = (id: string, revision: number, prefix: string) =>
    plugins.update(id, { revision, enabled: true, values: { prefix } })
  for (const id of ['a', 'b']) {
    await plugins.register({ ...manifest, id }, () => ({
      activate({ hooks, config }) {
        hooks.transformInput(({ text }) => text + config.prefix)
        hooks.on('chat.selected', () => events.push(String(config.prefix)))
      },
    }))
    await save(id, 0, id)
  }
  function check(prefix: string) {
    assert.equal(read(), `hello${prefix}b`)
    store.hooks.emit('chat.selected', { worldId: 1, chatId: null })
    assert.deepEqual(events.splice(0), [prefix, 'b'])
  }
  check('a')
  await save('a', 1, 'A')
  check('A')
  store.pluginSettings.write('a', 2, { enabled: true, values: { prefix: 'race' } })
  await assert.rejects(save('a', 2, 'failed'), { code: 'PLUGIN_SETTINGS_CONFLICT' })
  check('A')
})
test('Retiring a plugin cancels resource tasks even if an unrelated generation is pending', async (t) => {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  const running = Promise.withResolvers<void>()
  const host = new PluginHost(
    store,
    () => '',
    () => [running.promise],
  )
  t.after(async () => {
    running.resolve()
    await host.close()
    store.close()
  })
  const started = Promise.withResolvers<AbortSignal>()
  const finished = Promise.withResolvers<void>()
  await host.register({ ...manifest, resources: { discover: 'Check' } }, () => ({
    activate({ resource }) {
      resource(async (_, signal) => {
        started.resolve(signal)
        await finished.promise
        return { message: 'late' }
      })
    },
  }))
  const update = (revision: number, enabled: boolean) => host.update(manifest.id, { revision, enabled, values: {} })
  await update(0, true)
  const task = host.resource(manifest.id, { op: 'discover' }, new AbortController().signal)
  const failure = assert.rejects(task, { code: 'PLUGIN_RESOURCE_FAILED' })
  const signal = await started.promise
  await update(1, false)
  finished.resolve()
  assert.ok(signal.aborted)
  await failure
})

test('A changed manifest never returns obsolete fields or a value that is now a secret', async (t) => {
  const { service } = fixture()
  t.after(() => service.close())
  const { store, plugins } = service
  const id = 'changed'
  store.pluginSettings.write(id, 0, {
    enabled: true,
    values: { token: 'formerly-public', gone: 'obsolete', prefix: 'keep' },
  })
  await plugins.register(
    { ...manifest, id, settings: [...manifest.settings, { key: 'token', type: 'secret', label: 'Token' }] },
    () => ({
      activate() {
        assert.fail('The configuration needs review')
      },
    }),
  )
  const view = plugins.list()[0]!
  assert.equal(view.active, false)
  assert.ok(view.error)
  assert.deepEqual(view.values, { prefix: 'keep' })
  assert.doesNotMatch(JSON.stringify(view), /formerly-public|obsolete/)
})

test('A browser entry must be declared and remains private to the activated panel revision', async (t) => {
  const { service } = fixture()
  t.after(() => service.close())
  const { plugins } = service
  const loaded: string[] = []
  let entry = 'other.js'
  await plugins.register({ ...manifest, assets: ['view.js'] }, () => ({
    activate({ panel }) {
      panel({ title: 'View', entry, html: '<main></main>', permissions: ['messages.read'], floating: true })
    },
    panelScript(name) {
      loaded.push(name)
      return 'const marker = "</script><main>test marker</main>"'
    },
  }))
  const enable = () => plugins.update(manifest.id, { revision: 0, enabled: true, values: {} })
  await assert.rejects(enable())
  entry = '../view.js'
  await assert.rejects(enable())
  assert.deepEqual(loaded, [])
  entry = 'view.js'
  const view = await enable()
  assert.equal(view.panel?.presentation, 'floating')
  assert.ok(!('floating' in view.panel))
  assert.doesNotMatch(JSON.stringify(plugins.list()), /test marker/)
  assert.doesNotMatch(plugins.panel(manifest.id, view.revision), /<main>test marker/)
  assert.deepEqual(loaded, ['view.js'])
})
