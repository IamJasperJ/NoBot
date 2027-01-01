import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { type TestContext, test } from 'node:test'
import './setup.ts'
import { ChatStore } from '../src/chats/store.ts'
import { loadPlugins } from '../src/plugins/directory.ts'
import { createWorkspace } from '../src/server/workspace.ts'
import { dataRoot, privateDirectory } from '../src/storage/database.ts'

const options = (directory: string) => ({ directory, data: privateDirectory(dataRoot(), 'plugin-data'), admin: false })

const moduleCode = `
export async function activate({ hooks, config, files }) {
  await files({op:'write',name:'loaded',text:'ok'})
  hooks.transformInput(({ text }) => config.prefix + text)
}
`

function setup(t: TestContext) {
  const tmp = mkdtempSync(join(tmpdir(), 'nobot-plugin-directory-'))
  const root = join(tmp, 'plugins')
  const { plugins, panels, store, close } = createWorkspace(new ChatStore(new DatabaseSync(':memory:')))
  t.after(async () => {
    await close()
    rmSync(tmp, { recursive: true, force: true })
  })
  const logs: string[] = []
  t.mock.method(console, 'error', (line: string) => logs.push(line))
  function add(folder: string, id: string, code = moduleCode) {
    const path = join(root, folder)
    mkdirSync(path, { recursive: true })
    const settings = [{ key: 'prefix', label: 'Prefix', type: 'text', default: id }]
    const manifest = { apiVersion: 1, id, name: id, version: '1.0.0', settings }
    writeFileSync(join(path, 'manifest.json'), JSON.stringify(manifest))
    writeFileSync(join(path, 'index.mjs'), code)
    return path
  }
  const read = () => store.hooks.snapshot().input({ worldId: 1, chatId: null, preview: false, text: 'hello' })
  return { tmp, root, plugins, panels, store, add, logs, read }
}

test('Discovery accepts a missing root and imports local ESM code only when enabled', async (t) => {
  const { root, plugins, add, logs, read } = setup(t)
  assert.deepEqual(await loadPlugins(plugins, options(root)), [])
  assert.equal(existsSync(root), false)
  const path = add('手动安装 #1', 'example')
  writeFileSync(join(root, 'README.md'), '')
  assert.deepEqual(await loadPlugins(plugins, options(root)), [])
  assert.deepEqual(
    plugins.list().map((p) => p.id),
    ['example'],
  )
  assert.equal(existsSync(join(path, 'loaded')), false)
  const values = { prefix: 'first ' }
  await plugins.update('example', { revision: 0, enabled: true, values })
  assert.equal(existsSync(join(path, 'loaded')), false)
  assert.equal(existsSync(join(dataRoot(), 'plugin-data', 'example', 'loaded')), true)
  assert.equal(read(), 'first hello')
  await plugins.update('example', { revision: 1, enabled: false, values })
  assert.equal(read(), 'hello')
  assert.deepEqual(logs, [])
})

test('Startup skips all duplicates and invalid folders while activating valid plugins in folder order', async (t) => {
  const { root, plugins, store, add, logs, read } = setup(t)
  for (const id of ['shared', 'one', 'two']) store.pluginSettings.write(id, 0, { enabled: true, values: {} })
  const copyA = add('copy-a', 'shared')
  const copyB = add('copy-b', 'shared')
  add('z-last', 'one')
  add('a-first', 'two')
  const bad = add('bad', 'malformed')
  writeFileSync(join(bad, 'manifest.json'), 'private-malformed-content')
  const large = add('large', 'large')
  writeFileSync(join(large, 'manifest.json'), ' '.repeat(128 * 1024), { flag: 'a' })
  rmSync(join(add('missing', 'missing'), 'index.mjs'))
  add('nested/subfolder', 'nested')
  const issues = await loadPlugins(plugins, options(root))
  assert.deepEqual(
    issues.sort((a, b) => a.directory.localeCompare(b.directory)),
    [
      { directory: 'bad', reason: 'invalid' },
      { directory: 'copy-a', reason: 'duplicate' },
      { directory: 'copy-b', reason: 'duplicate' },
      { directory: 'large', reason: 'invalid' },
      { directory: 'missing', reason: 'invalid' },
      { directory: 'nested', reason: 'invalid' },
    ],
  )
  for (const path of [copyA, copyB]) assert.equal(existsSync(join(path, 'loaded')), false)
  assert.equal(read(), 'onetwohello')
  assert.equal(logs.length, issues.length)
  for (const line of logs) {
    assert.equal(JSON.parse(line).stage, 'discover')
    assert.ok(!line.includes(root) && !line.includes('private-malformed-content'))
  }
})

test('Discovery rejects symbolic links, including an entry replaced before activation', async (t) => {
  const { root, tmp, plugins, add } = setup(t)
  const good = add('good', 'good')
  const alias = join(tmp, 'alias')
  symlinkSync(root, alias, 'dir')
  assert.deepEqual(await loadPlugins(plugins, options(alias)), [{ directory: 'alias', reason: 'invalid' }])
  symlinkSync(good, join(root, 'linked'), 'dir')
  function replace(folder: string, file: string) {
    rmSync(join(folder, file))
    symlinkSync(join(good, file), join(folder, file))
  }
  replace(add('manifest', 'manifest'), 'manifest.json')
  replace(add('entry', 'entry'), 'index.mjs')
  const late = add('late', 'late')
  const issues = await loadPlugins(plugins, options(root))
  assert.deepEqual(issues.map((issue) => issue.directory).sort(), ['entry', 'linked', 'manifest'])
  assert.ok(issues.every((issue) => issue.reason === 'invalid'))
  replace(late, 'index.mjs')
  await assert.rejects(plugins.update('late', { revision: 0, enabled: true, values: {} }), { code: 'PLUGIN_FAILED' })
  assert.equal(existsSync(join(good, 'loaded')), false)
})

test('Only a named activate export is accepted and a broken module cannot block startup', async (t) => {
  const { root, plugins, store, add, read } = setup(t)
  add('bad', 'bad', 'export default function activate() {}')
  add('good', 'good')
  for (const id of ['bad', 'good']) store.pluginSettings.write(id, 0, { enabled: true, values: {} })
  assert.deepEqual(await loadPlugins(plugins, options(root)), [])
  const [bad, good] = plugins.list()
  assert.ok(bad?.enabled && !bad.active && bad.error)
  assert.equal(good?.active, true)
  assert.equal(read(), 'goodhello')
})

test('A different installation cannot opt into direct access by declaring the bridge ID', async (t) => {
  const { root, plugins, add } = setup(t)
  add(
    'different-directory',
    'tavern-bridge',
    `export function activate({panel}){panel({title:'Test',html:'<p>Test</p>',permissions:['variables.write']})}`,
  )
  assert.deepEqual(await loadPlugins(plugins, { ...options(root), directPanels: new Set(['tavern-bridge']) }), [])
  const view = await plugins.update('tavern-bridge', { revision: 0, enabled: true, values: {} })
  assert.ok(view.panel)
  assert.equal(view.panel.direct, undefined)
})

const contextModule = `
export function activate({ panel, config }) {
  const permissions = ['messages.read', 'context.read', 'context.write', 'generation.draft']
  if (config.prefix === 'extra') permissions.push('messages.write')
  panel({ title: 'Context', html: '<main></main>', permissions })
}
`

test('Context automation allows raw drafts only and preserves grant lifetimes on reload', async (t) => {
  const { root, plugins, panels, store, add } = setup(t)
  const id = 'story-summary'
  add(id, id, contextModule)
  store.pluginSettings.write(id, 0, { enabled: true, values: {} })
  assert.deepEqual(await loadPlugins(plugins, { ...options(root), contextPanels: new Set([id]) }), [])
  const panel = plugins.list()[0]?.panel
  assert.ok(panel?.contextAutomation && panel.permissions)
  assert.equal(panel.direct, undefined)
  const chat = store.start(1, { actors: [], muted: [] })
  const denied = { code: 'PLUGIN_ACCESS_DENIED' }
  assert.throws(() => panels.open(chat, id, 1, ['messages.write']), denied)
  const { token } = panels.open(chat, id, 1, panel.permissions)
  assert.throws(() => panels.draftSignal(chat, id, token, true), denied)
  const raw = panels.draftSignal(chat, id, token, false)
  await assert.rejects(plugins.update(id, { revision: 1, enabled: true, values: { prefix: 'extra' } }), {
    code: 'PLUGIN_CAPABILITY_DENIED',
  })
  assert.equal(raw.aborted, false)
  const next = await plugins.update(id, { revision: 1, enabled: true, values: { prefix: 'next' } })
  assert.equal(next.panel?.contextAutomation, true)
  assert.equal(raw.aborted, true)
  assert.throws(() => panels.draftSignal(chat, id, token, false), denied)
  const renewed = panels.open(chat, id, next.revision, panel.permissions)
  const signal = panels.draftSignal(chat, id, renewed.token, false)
  panels.revoke(renewed.token, chat.worldId, chat.id, id)
  assert.equal(signal.aborted, true)
})

test('A manifest ID, ordinary installation or direct script panel cannot grant context automation', async (t) => {
  const { root, plugins, add } = setup(t)
  add('renamed', 'story-summary', contextModule)
  add('third-party', 'third-party', contextModule)
  add('tavern-bridge', 'tavern-bridge', contextModule)
  const issues = await loadPlugins(plugins, {
    ...options(root),
    contextPanels: new Set(['story-summary']),
    directPanels: new Set(['tavern-bridge']),
  })
  assert.deepEqual(issues, [])
  for (const id of ['story-summary', 'third-party', 'tavern-bridge']) {
    const view = await plugins.update(id, { revision: 0, enabled: true, values: {} })
    assert.ok(view.panel)
    assert.equal(view.panel.contextAutomation, undefined)
    assert.equal(!!view.panel.direct, id === 'tavern-bridge')
  }
})

test('Unsatisfied capabilities are reported without activating the plugin or rewriting its configuration', async (t) => {
  const { root, add, plugins } = setup(t)
  const dir = add('sample', 'sample')
  const manifest = {
    apiVersion: 1,
    id: 'sample',
    name: 'Sample',
    version: '1',
    requires: ['actions.review', 'future.quiet'],
  }
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest))
  const issues = await loadPlugins(plugins, options(root))
  assert.deepEqual(issues, [{ directory: 'sample', reason: 'unsupported', missing: ['future.quiet'] }])
  assert.deepEqual(plugins.list(), [])
  await assert.rejects(
    plugins.register(manifest, () => ({ activate() {} })),
    { code: 'PLUGIN_INVALID' },
  )
})
