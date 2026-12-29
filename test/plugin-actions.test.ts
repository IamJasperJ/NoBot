import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { ChatStore } from '../src/chats/store.ts'
import { createWorkspace } from '../src/server/workspace.ts'

const manifest = {
  apiVersion: 1,
  id: 'reviewer',
  name: 'Reviewer',
  version: '1',
  actions: [
    { id: 'selected', label: 'Selected', placement: 'message' },
    { id: 'wait', label: 'Wait', placement: 'chat' },
  ],
}

test('Menu actions use only the selected path and disabling a plugin cancels pending actions', async (t) => {
  const backend = createWorkspace(new ChatStore(new DatabaseSync(':memory:')))
  t.after(() => backend.close())
  const { plugins, store } = backend
  const started = Promise.withResolvers<AbortSignal>()
  const calls: string[] = []
  await plugins.register(manifest, () => ({
    activate({ action }) {
      action('selected', ({ message }) => {
        calls.push(message!.content)
        return message!.content
      })
      action('wait', ({ signal }) => {
        started.resolve(signal)
        return new Promise<string>(() => {})
      })
    },
  }))
  const run = await plugins.update('reviewer', { enabled: true, revision: 0, values: {} })
  const post = async (url: string, data: unknown) =>
    backend.app.request(`http://localhost/api/worlds/1/chats${url}`, {
      method: 'POST',
      headers: { 'x-nobot': '1', 'content-type': 'application/json' },
      body: JSON.stringify(data),
    })
  const seed = {
    options: {},
    roster: { actors: [], muted: [] },
    history: JSON.stringify({ is_user: false, name: 'Reader', mes: 'One', swipes: ['One', 'Other'], swipe_id: 0 }),
  }
  const chat = await store.files.create(1, seed)
  const other = await store.files.create(1, seed)
  assert.ok(chat.leaf && other.leaf)
  const path = `/${chat.id}/plugin-actions/reviewer/`
  const call = (name: string, messageId?: number, revision = chat.revision) =>
    post(path + name, { revision, messageId })
  const inactive = store.alternatives(chat, chat.leaf).find((row) => row.id !== chat.leaf)
  assert.ok(inactive)
  assert.equal((await call('selected', inactive.id)).status, 400)
  assert.equal((await call('selected', other.leaf)).status, 400)
  assert.equal((await call('selected', chat.leaf, chat.revision + 1)).status, 409)
  assert.equal((await call('selected')).status, 400)
  assert.equal((await call('wait', chat.leaf)).status, 400)
  assert.deepEqual(await (await call('selected', chat.leaf)).json(), { text: 'One' })
  assert.deepEqual(calls, ['One'])
  const pending = call('wait')
  const signal = await started.promise
  await plugins.update('reviewer', { enabled: false, revision: run.revision, values: {} })
  assert.equal(signal.aborted, true)
  assert.equal((await pending).status, 400)
  assert.equal((await call('selected', chat.leaf)).status, 400)
  assert.deepEqual(calls, ['One'])
})
test('Only input actions accept confirmed text, and action results allow local images only', async (t) => {
  const backend = createWorkspace(new ChatStore(new DatabaseSync(':memory:')))
  t.after(() => backend.close())
  const { store, plugins } = backend
  const pixel = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64',
  )
  const calls: string[] = []
  await plugins.register(
    {
      ...manifest,
      actions: [
        { id: 'render', label: 'Render', placement: 'chat', input: { label: 'Text' }, timeoutMs: 600000 },
        { id: 'info', label: 'Info', placement: 'chat' },
      ],
    },
    () => ({
      activate({ action, saveImage }) {
        action('info', () => 'Ready')
        action('render', ({ input }) => {
          calls.push(input!)
          return { images: [input === 'external' ? 'https://example.invalid/content.png' : saveImage(pixel)] }
        })
      },
    }),
  )
  await plugins.update(manifest.id, { enabled: true, revision: 0, values: {} })
  const chat = store.start(1, { actors: [], muted: [] })
  const post = (id: string, value?: string) =>
    backend.app.request(`http://localhost/api/worlds/1/chats/${chat.id}/plugin-actions/reviewer/${id}`, {
      method: 'POST',
      headers: { 'x-nobot': '1', 'content-type': 'application/json' },
      body: JSON.stringify({ revision: chat.revision, input: value }),
    })
  for (const value of [undefined, ' ', 'x'.repeat(40001)]) assert.equal((await post('render', value)).status, 400)
  assert.equal((await post('info', 'unexpected')).status, 400)
  assert.equal(calls.length, 0)
  const result = (await (await post('render', 'A field')).json()) as { images: string[] }
  assert.match(result.images[0]!, /^\/api\/images\/[a-f0-9]{64}$/)
  const image = await backend.app.request(`http://localhost${result.images[0]}`)
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), pixel)
  const failed = await post('render', 'external')
  assert.equal(failed.status, 400)
  assert.doesNotMatch(await failed.text(), /example\.invalid/)
  assert.deepEqual(calls, ['A field', 'external'])
  assert.equal(store.cursor(chat.id, 1).leaf, null)
})
