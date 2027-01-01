import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { type TestContext, test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { fauxAssistantMessage } from '@earendil-works/pi-ai'
import type { ImageFeed, ImageTask } from '../shared/image-tasks.ts'
import { fieldOptions } from '../shared/plugin-form.ts'
import { pluginManifest, resolveValues } from '../shared/plugins.ts'
import { ChatStore } from '../src/chats/store.ts'
import { imageHistory } from '../src/plugins/image-input.ts'
import { createWorkspace } from '../src/server/workspace.ts'
import { modelFixture } from './model-fixture.ts'

const install = modelFixture([{ id: 'image-rewrite' }])

const model = { type: 'select', key: 'model', label: 'Model', options: ['basic', 'pro', 'legacy'], default: 'basic' }
const quality = {
  type: 'select',
  key: 'quality',
  label: 'Quality',
  options: ['auto', 'low', 'high'],
  default: 'auto',
  optionRules: [
    { when: { model: 'basic' }, options: ['auto', 'low'] },
    { when: { model: ['pro', 'basic'] }, options: ['high', 'auto'] },
  ],
}
const manifest = {
  apiVersion: 1,
  version: '1',
  id: 'demo',
  name: 'Demo',
  settings: [
    { type: 'number', key: 'steps', label: 'Steps', min: 0, max: 100, integer: true, default: 32 },
    { type: 'number', key: 'cfg', label: 'CFG', default: 5 },
    { type: 'text', key: 'template', label: 'Portrait', template: true, nonBlank: true, default: 'describe' },
    { type: 'text', key: 'prefix', label: 'Prefix', default: '' },
    { type: 'secret', key: 'token', label: 'Token' },
    quality,
    model,
  ],
  actions: [
    {
      id: 'draw',
      label: 'Draw',
      placement: 'chat',
      input: {
        label: 'Prompt',
        images: true,
        rewrite: 'rewrite',
        overrides: ['steps', 'cfg', 'model', 'quality', 'template'],
      },
    },
  ],
}

test('Option restrictions validate dependencies, defaults and subsets in declaration order', () => {
  const { settings } = pluginManifest.parse(manifest)
  const select = settings.find((f) => f.type === 'select' && f.key === 'quality')!
  assert.ok(select.type === 'select')
  assert.deepEqual(fieldOptions(select, { model: 'basic' }), ['auto', 'low'])
  assert.deepEqual(fieldOptions(select, { model: 'legacy' }), quality.options)
  assert.equal(resolveValues(settings, { quality: 'high' }), undefined)
  assert.equal(resolveValues(settings, { steps: 14.5 }), undefined)
  assert.equal(resolveValues(settings, { template: '  \t ' }), undefined)
  assert.deepEqual(resolveValues(settings, { model: 'pro', quality: 'high', cfg: 5.1, steps: 0, template: '  X  ' }), {
    model: 'pro',
    quality: 'high',
    cfg: 5.1,
    steps: 0,
    template: '  X  ',
    prefix: '',
  })
  for (const rule of [
    { when: {}, options: ['high'] },
    { when: { model: 'missing' }, options: ['high'] },
    { when: { model: 'basic' }, options: ['high'] },
    { when: { model: 'pro' }, options: ['low', 'low'] },
    { when: { model: 'pro' }, options: ['invalid'] },
    { when: { token: 'secret' }, options: ['high'] },
    { when: { quality: 'low' }, options: ['low'] },
    { when: { missing: true }, options: ['low'] },
  ])
    assert.equal(
      pluginManifest.safeParse({
        ...manifest,
        settings: [...manifest.settings.filter((f) => f.key !== 'quality'), { ...quality, optionRules: [rule] }],
      }).success,
      false,
    )
})

function fixture(t: TestContext) {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  const service = createWorkspace(store)
  t.after(() => service.close())
  const chat = store.start(1, { actors: [], muted: [] })
  const base = 'http://localhost/api'
  const path = `${base}/worlds/1/chats/${chat.id}`
  const send = (body: object, settings = false) =>
    service.app.request(settings ? `${base}/plugins/demo` : `${path}/plugin-actions/demo/draw/images`, {
      method: settings ? 'PUT' : 'POST',
      headers: { 'x-nobot': '1', 'content-type': 'application/json' },
      body: JSON.stringify(settings ? body : { revision: chat.revision, ...body }),
    })
  async function start(body: object) {
    const res = await send(body)
    assert.equal(res.status, 202)
    const { ticket } = (await res.json()) as ImageTask
    await setImmediate()
    const feed = (await (await service.app.request(`${path}/generated-images`)).json()) as ImageFeed
    return feed.tasks.find((task) => task.ticket === ticket)
  }
  return { plugins: service.plugins, store, chat, send, start }
}

test('An upgraded configuration stays editable and inactive until all its invalid fields are corrected', async (t) => {
  const { store, plugins, send } = fixture(t)
  const saved = { steps: 14.5, cfg: 5.1, model: 'basic', quality: 'high', template: '  ', prefix: 'keep' }
  store.pluginSettings.write('demo', 0, { enabled: true, values: saved })
  let starts = 0
  await plugins.register(manifest, () => ({
    activate(context) {
      starts++
      context.action('draw', () => 'unused')
    },
  }))
  const original = plugins.list()[0]!
  assert.equal(original.active, false)
  assert.deepEqual(original.values, saved)
  assert.match(original.error!, /Steps/)
  const values = { ...saved }
  for (const [field, fix] of [
    ['steps', 32],
    ['template', ' valid '],
    ['quality', 'low'],
  ] as const) {
    const res = await send({ revision: 1, enabled: true, values }, true)
    assert.equal(res.status, 400)
    assert.equal(((await res.json()) as { field: string }).field, `values.${field}`)
    assert.deepEqual(store.pluginSettings.read('demo').values, saved)
    Object.assign(values, { [field]: fix })
  }
  assert.equal(starts, 0)
  assert.equal((await send({ revision: 1, enabled: true, values }, true)).status, 200)
  assert.equal(starts, 1)
  assert.deepEqual(store.pluginSettings.read('demo').values, values)
})

test('Check effective overrides before rewriting or rendering; redact explicit failures and generation text', async (t) => {
  const { store, chat, plugins, send, start } = fixture(t)
  const url = store.images.add(Buffer.from('R0lGODlhAQABAAAAACwAAAAAAQABAAA=', 'base64'))
  const credential = 'private-plugin-secret'
  const key = 'private-connection-key'
  const calls: string[] = []
  await store.catalog.saveKey('compatible', { baseUrl: 'https://model.invalid/v1', apiKey: key })
  const request = t.mock.method(store.catalog, 'modelRequest', async () => {
    throw Error('Unexpected model call')
  })
  await plugins.register(manifest, () => ({
    activate({ imageInput, action, secret }) {
      imageInput('draw', (event) => {
        calls.push('prepare')
        if (event.value === 'fail') return { error: `Rejected ${secret('token')} ${key}` }
        if (event.value === 'exception') throw Error('PRIVATE_STACK')
        if (event.value === 'oversized') return { error: 'PRIVATE_BODY'.repeat(100) }
        if (event.value === 'multiline') return { error: 'Oops\nPRIVATE_STACK' }
        if (event.value === 'workflow') return { error: '{"nodes":"PRIVATE_WORKFLOW"}' }
        if (event.value === 'invalid') return { value: 'test', overrides: { steps: 14.5 }, instruction: 'bad' }
        if (event.value === 'forbidden')
          return { value: 'test', overrides: { token: 'unexpected' }, instruction: 'bad' }
        return { value: event.value }
      })
      action('draw', ({ overrides }) => {
        calls.push('draw')
        assert.deepEqual(overrides, { quality: 'high' })
        return { images: [url], generationText: `Ink ${secret('token')} ${key}` }
      })
    },
  }))
  await plugins.update('demo', {
    revision: 0,
    enabled: true,
    values: { model: 'pro', quality: 'high' },
    secrets: { token: credential },
  })
  for (const [overrides, field] of [
    [{ steps: 14.5 }, 'steps'],
    [{ template: '  ' }, 'template'],
    [{ model: 'basic' }, 'quality'],
  ] as const) {
    const response = await send({ input: 'test', overrides })
    assert.equal(response.status, 400)
    assert.equal(((await response.json()) as { field: string }).field, `overrides.${field}`)
  }
  assert.equal(calls.length, 0)
  const failed = await start({ input: 'fail' })
  assert.equal(failed?.phase, 'failed')
  assert.match(failed?.error ?? '', /Rejected \*\*\* \*\*\*/)
  for (const input of ['exception', 'oversized', 'multiline', 'workflow', 'invalid', 'forbidden']) {
    const task = await start({ input })
    assert.equal(task?.phase, 'failed')
    assert.doesNotMatch(task!.error!, /PRIVATE|unexpected|\n/)
    if (input === 'invalid') assert.match(task!.error!, /Steps/)
  }
  assert.equal(request.mock.callCount(), 0)
  assert.ok(!calls.includes('draw'))
  assert.equal(await start({ input: 'original', overrides: { quality: 'high' } }), undefined)
  assert.deepEqual(calls.slice(-2), ['prepare', 'draw'])
  const entry = imageHistory(store, chat, 'demo')[0]!
  assert.equal(entry.value, 'original')
  assert.equal(entry.generationText, 'Ink *** ***')
})

test('The finish stage can reject rewritten text without exposing model output or starting the action', async (t) => {
  const { store, chat, plugins } = fixture(t)
  const mock = install(t)
  mock.setResponses([fauxAssistantMessage('Private rewrite')])
  store.preferences.update({ model: 'deepseek/image-rewrite' })
  const stages: string[] = []
  await plugins.register(manifest, () => ({
    activate({ action, imageInput }) {
      imageInput('draw', (event) => {
        stages.push(String(event.stage))
        if (event.stage === 'prepare') return { value: 'an island', instruction: 'Describe the image' }
        assert.equal(event.reply, 'Private rewrite')
        return { error: 'Expected a description of the scene' }
      })
      action('draw', () => assert.fail('Image generation must not start'))
    },
  }))
  await plugins.update('demo', { revision: 0, enabled: true, values: {} })
  await assert.rejects(
    plugins.prepare('demo', 'draw', chat, undefined, new AbortController().signal, undefined, { rewrite: 'island' }),
    { code: 'PLUGIN_PREPARATION_REJECTED', values: { reason: 'Expected a description of the scene' } },
  )
  assert.deepEqual(stages, ['prepare', 'finish'])
  assert.equal(mock.state.callCount, 1)
})

test('A truncated rewrite cannot spend an image request or silently change the original input', async (t) => {
  const { store, chat, plugins } = fixture(t)
  const mock = install(t)
  mock.setResponses([fauxAssistantMessage('partial', { stopReason: 'length' })])
  store.preferences.update({ model: 'deepseek/image-rewrite' })
  await plugins.register(manifest, () => ({
    activate({ action }) {
      action('draw', () => assert.fail('unexpected action'))
    },
  }))
  await plugins.update('demo', { revision: 0, enabled: true, values: {} })
  await assert.rejects(
    plugins.prepare('demo', 'draw', chat, undefined, new AbortController().signal, undefined, { rewrite: 'before' }),
    { code: 'PLUGIN_REWRITE_TRUNCATED' },
  )
  assert.equal(mock.state.callCount, 1)
})
