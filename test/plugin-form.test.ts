import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { pluginManifest } from '../shared/plugins.ts'
import { ChatStore } from '../src/chats/store.ts'
import { createWorkspace } from '../src/server/workspace.ts'

const manifest = {
  apiVersion: 1,
  id: 'example',
  version: '1',
  name: 'Example',
  settings: [
    { type: 'text', key: 'address', default: '', label: 'Address' },
    { type: 'secret', key: 'token', label: 'Token', urlKey: 'address' },
    { type: 'boolean', key: 'auto', label: 'Auto', default: false },
    { type: 'number', key: 'size', label: 'Size', default: 10, min: 1, max: 200 },
    { type: 'text', key: 'model', label: 'Model', default: '' },
    { type: 'boolean', key: 'fast', label: 'Fast', default: true },
  ],
  resources: {
    discover: 'List',
    discovery: [{ id: 'models', keys: ['models'], inputs: ['size'] }],
    profileSet: { label: 'Profile', keys: ['size', 'fast', 'model'] },
  },
  actions: [
    {
      id: 'make',
      label: 'Make',
      placement: 'chat',
      input: { images: true, label: 'Prompt', intercept: { auto: true }, overrides: ['size', 'model', 'fast'] },
    },
  ],
}
const form = (...items: unknown[]) => ({
  ...manifest,
  settingsUI: { sections: [{ id: 'params', label: 'Params', items }] },
})
test('Layout bindings validate cross references and reject implicit consent and credential writes', () => {
  assert.ok(
    pluginManifest.safeParse(
      form(
        { field: 'model', control: 'combobox', source: 'models' },
        { field: 'size', control: 'slider', range: { min: 1, max: 100, step: 0.5 } },
      ),
    ).success,
  )
  const button = (operation: string, values?: object) => ({ operation, label: 'Click', values })
  for (const target of ['address', 'token', 'auto', 'missing']) {
    assert.equal(
      pluginManifest.safeParse(form({ field: 'model', actions: [button('patch', { [target]: true })] })).success,
      false,
    )
    assert.equal(
      pluginManifest.safeParse({ ...manifest, resources: { profileSet: { label: 'Bad', keys: [target] } } }).success,
      false,
    )
  }
  for (const item of [
    { field: 'token', actions: [button('copy')] },
    { field: 'size', actions: [button('patch', { size: 201 })] },
    { field: 'size', control: 'slider', range: { min: 0, max: 50, step: 1 } },
    { field: 'model', control: 'combobox', source: 'missing' },
    { field: 'model', onChange: 'eval()' },
    { type: 'choice', label: 'Bad', control: 'segmented', options: [] },
    {
      type: 'choice',
      label: 'Bad',
      control: 'select',
      options: [
        { label: 'A', values: { size: 4 } },
        { label: 'B', values: { fast: true } },
      ],
    },
  ])
    assert.equal(pluginManifest.safeParse(form(item)).success, false)
  assert.equal(
    pluginManifest.safeParse(form({ field: 'size' }, { type: 'row', items: [{ field: 'size' }] })).success,
    false,
  )
})

test('Profile writes are typed, scoped per account and plugin, and protected by revisions', async (t) => {
  const workspace = () => createWorkspace(new ChatStore(new DatabaseSync(':memory:')))
  const first = workspace(),
    other = workspace()
  for (const w of [first, other]) {
    t.after(() => w.close())
    for (const id of ['example', 'second'])
      await w.plugins.register({ ...manifest, id }, async () => ({ activate() {} }))
  }
  const call = (data: object) =>
    first.app.request('http://localhost/api/plugins/example/profiles', {
      method: 'POST',
      headers: { 'x-nobot': '1', 'content-type': 'application/json' },
      body: JSON.stringify(data),
    })
  const values = { size: 110, fast: false, model: 'x'.repeat(4000) }
  const create = { op: 'create', name: 'A', values }
  const res = await call(create)
  assert.equal(res.status, 200)
  const summary = (await res.json()) as { id: string; revision: number; name: string }
  assert.deepEqual(Object.keys(summary).sort(), ['id', 'name', 'revision'])
  const url = 'http://localhost/api/plugins/example/profiles'
  assert.deepEqual(await (await first.app.request(url)).json(), [summary])
  const get = async () => (await first.app.request(`${url}/${summary.id}`)).json()
  const saved = { ...summary, values }
  assert.deepEqual(await get(), saved)
  assert.equal(await (await other.app.request(`${url}/${summary.id}`)).json(), null)
  assert.deepEqual(other.plugins.profiles('example').list(), [])
  assert.deepEqual(first.plugins.profiles('second').list(), [])
  assert.equal((await call(create)).status, 409)
  for (const patch of [
    { auto: true },
    { size: '2' },
    { token: 'private' },
    { address: 'new' },
    { size: 0 },
    { fast: null },
  ]) {
    assert.equal((await call({ ...create, name: 'invalid', values: { ...values, ...patch } })).status, 400)
  }
  assert.deepEqual(await (await call({ ...saved, op: 'update', name: 'B' })).json(), {
    ...summary,
    name: 'B',
    revision: 2,
  })
  const remove = { op: 'remove', id: saved!.id, revision: saved!.revision }
  assert.equal((await call(remove)).status, 409)
  assert.equal(await (await call({ ...remove, revision: 2 })).json(), null)
  assert.equal(await get(), null)
  assert.deepEqual(first.plugins.profiles('example').list(), [])
})

test('Discovery forwards only the declared draft fields and rejects stale revisions and unrelated groups', async (t) => {
  const w = createWorkspace(new ChatStore(new DatabaseSync(':memory:')))
  t.after(() => w.close())
  const requests: unknown[] = []
  await w.plugins.register(
    {
      ...manifest,
      actions: [],
      resources: { ...manifest.resources, document: 'model', file: { label: 'Text', extension: '.txt' } },
    },
    async () => ({
      activate({ resource }) {
        resource((request) => {
          requests.push(request)
          return { choices: { models: ['A'] } }
        })
      },
    }),
  )
  await w.plugins.update('example', { enabled: true, revision: 0, values: {} })
  const call = (data: object) =>
    w.app.request('http://localhost/api/plugins/example/resources', {
      method: 'POST',
      headers: { 'x-nobot': '1', 'content-type': 'application/json' },
      body: JSON.stringify(data),
    })
  const draft = { op: 'discover', revision: 1, group: 'models', values: { size: 25 } }
  assert.equal((await call(draft)).status, 200)
  assert.equal((await call({ ...draft, revision: 0 })).status, 409)
  for (const bad of [
    { group: 'absent' },
    { values: { address: 'changed' } },
    { values: { token: 'wrong' } },
    { values: { size: 300 } },
    { values: { fast: false } },
  ]) {
    assert.equal((await call({ ...draft, ...bad })).status, 400)
  }
  for (const name of ['../x.txt', 'x.js', 'a/b.txt']) assert.equal((await call({ op: 'read', name })).status, 400)
  assert.deepEqual(requests, [draft])
  assert.equal(w.plugins.list()[0]?.values.size, 10)
})

test('Section controls reject ambiguous, missing or cross-section references', () => {
  const template = { key: 'prompt', type: 'text', label: 'Prompt', template: true, default: 'Text' }
  const choice = {
    type: 'choice',
    id: 'mode',
    label: 'Mode',
    control: 'segmented',
    options: [
      { label: 'A', values: { auto: false } },
      { label: 'B', values: { auto: true } },
    ],
  }
  const profiles = { type: 'profiles' }
  const controls = { id: 'controls', label: 'Controls', items: [choice, profiles], summary: { choice: 'mode' } }
  const templates = { id: 'prompts', label: 'Prompts', presentation: 'templates', items: [{ field: 'prompt' }] }
  const accepts = (...sections: unknown[]) =>
    pluginManifest.safeParse({ ...manifest, settings: [...manifest.settings, template], settingsUI: { sections } })
      .success
  assert.ok(accepts(controls, templates))
  assert.ok(accepts({ ...templates, presentation: 'fields' }))
  assert.ok(!accepts({ ...templates, items: [{ field: 'model' }] }))
  assert.ok(!accepts({ ...templates, items: [profiles] }))
  assert.ok(!accepts(controls, { ...templates, summary: { choice: 'mode' } }))
  assert.ok(!accepts({ ...controls, items: [choice, choice] }))
  assert.ok(!accepts({ ...controls, items: [choice, profiles, profiles] }))
  assert.ok(!accepts({ ...controls, summary: ['auto'] }))
  assert.ok(
    !pluginManifest.safeParse({ ...manifest, resources: undefined, settingsUI: { sections: [controls] } }).success,
  )
})

test('An SDK reader rejects invalid lookups, stale profile fields and calls after deactivation', async (t) => {
  const w = createWorkspace(new ChatStore(new DatabaseSync(':memory:')))
  t.after(() => w.close())
  const contexts: import('../src/plugins/instance.ts').PluginContext[] = []
  await w.plugins.register(
    { ...manifest, actions: [], resources: { profileSet: manifest.resources.profileSet } },
    async () => ({
      activate(context) {
        contexts.push(context)
      },
    }),
  )
  await w.plugins.update('example', { enabled: true, revision: 0, values: {} })
  const reader = contexts[0]!.profiles
  const stored = w.store.pluginSettings
  stored.updateProfile('example', { op: 'create', name: 'Old', values: { removed: 'private' } })
  const [summary] = await reader.list()
  assert.deepEqual(Object.keys(summary!).sort(), ['id', 'name', 'revision'])
  await assert.rejects(reader.get(summary!.id), { code: 'PLUGIN_CONFIG' })
  await assert.rejects(reader.findByName('Old'), { code: 'PLUGIN_CONFIG' })
  await assert.rejects(reader.get('bad'), { code: 'PLUGIN_CONFIG' })
  await assert.rejects(reader.findByName(' '), { code: 'PLUGIN_CONFIG' })
  assert.equal(await reader.findByName('missing'), null)
  await w.plugins.update('example', { enabled: false, revision: 1, values: {} })
  await assert.rejects(reader.list(), { name: 'AbortError' })
})
