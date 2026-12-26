import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { ChatStore } from '../src/chats/store.ts'
import { createApp } from '../src/server/app.ts'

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
  const backend = createApp(new ChatStore(new DatabaseSync(':memory:')))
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
