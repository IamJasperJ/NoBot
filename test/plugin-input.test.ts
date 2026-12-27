import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { ChatStore } from '../src/chats/store.ts'
import { createWorkspace } from '../src/server/workspace.ts'

test('Action preparation isolates private descriptions and explicit overrides cannot change credentials', async (t) => {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  const backend = createWorkspace(store)
  t.after(() => backend.close())
  const plugin = 'artist'
  const portrait = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64',
  )
  const actor = store.characters.create({
    name: 'Robin',
    description: 'PRIVATE',
    publicDescription: 'Journeyman',
    avatar: store.images.add(portrait),
  })
  const world = store.worlds.create('Realm')
  store.cast.add(world.id, actor.id)
  const start = store.start(world.id, { actors: [actor.id], muted: [] })
  const visible = store.play.append(start, { kind: 'player', text: 'A field' }).cursor
  const hidden = store.play.append(visible, { kind: 'comment', text: 'HIDDEN' }).cursor
  const chat = store.play.append(hidden, { kind: 'player', text: 'EXCLUDED' }).cursor
  const current = store.play.visibility(chat, chat.leaf!, true)
  const role = store.participants.summary(current)[0]!.id
  await backend.plugins.register(
    {
      apiVersion: 1,
      id: plugin,
      name: plugin,
      version: '1',
      settings: [
        { type: 'text', key: 'endpoint', label: 'Server', default: 'internal' },
        { type: 'number', key: 'height', label: 'Height', default: 64, min: 1, max: 2000 },
      ],
      actions: [
        {
          id: 'image',
          placement: 'chat',
          label: 'Art',
          input: { label: 'Text', sources: ['character', 'recent'], avatars: true, overrides: ['height'] },
        },
      ],
      resources: { discover: 'Check' },
    },
    () => ({
      activate({ action, resource }) {
        action('image', ({ avatar, expand, overrides }) =>
          JSON.stringify({ avatar: !!avatar('character'), prompt: expand('{{char}}'), overrides }),
        )
        resource(() => ({ choices: { height: ['20'] } }))
      },
    }),
  )
  const url = `/worlds/${current.worldId}/chats/${current.id}/plugin-actions/artist/image`
  async function run(path: string, value: object) {
    return backend.app.request(`http://localhost/api${path}`, {
      method: 'POST',
      headers: { 'x-nobot': '1', 'content-type': 'application/json' },
      body: JSON.stringify(value),
    })
  }
  const request = (value: object, prepare = false) =>
    run(prepare ? `${url}/prepare` : url, { actor: role, revision: current.revision, ...value })
  assert.equal((await run('/plugins/artist/resources', { op: 'discover' })).status, 400)
  const active = await backend.plugins.update(plugin, { enabled: true, revision: 0, values: {} })
  assert.equal((await run('/plugins/artist/resources', { op: 'discover' })).status, 200)
  assert.equal((await run('/plugins/artist/resources', { op: 'read', name: 'x.json' })).status, 400)
  const text = async (source: string) => await (await request({ task: { source } }, true)).json()
  assert.deepEqual(await text('recent'), { text: 'A field' })
  assert.deepEqual(await text('character'), { text: 'Robin\nJourneyman' })
  assert.equal((await request({ task: { source: 'raw' } }, true)).status, 400)
  assert.equal((await request({ task: { rewrite: 'raw' } }, true)).status, 400)
  const input = 'demo'
  assert.equal((await request({ input, overrides: { endpoint: 'remote' } })).status, 400)
  assert.equal((await request({ input, overrides: { height: 2001 } })).status, 400)
  assert.equal((await request({ input, source: 'raw' })).status, 400)
  const result = async (extra: object = {}) =>
    JSON.parse(((await (await request({ input, ...extra })).json()) as { text: string }).text)
  assert.deepEqual(await result(), { avatar: false, prompt: 'Robin', overrides: {} })
  assert.deepEqual(await result({ avatars: true, overrides: { height: 80 } }), {
    avatar: true,
    prompt: 'Robin',
    overrides: { height: 80 },
  })
  assert.equal(active.values.height, 64)
  assert.equal(store.cursor(current.id, current.worldId).revision, current.revision)
})

test('Illustrations stay with a selected message, survive a fork and never become model attachments', async (t) => {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  t.after(() => store.close())
  const first = store.images.add(
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    ),
  )
  const second = store.images.add(Buffer.from('R0lGODlhAQABAAAAACwAAAAAAQABAAA=', 'base64'))
  const actor = store.characters.create({ name: 'Host', greeting: 'Welcome' })
  const chat = store.start(1, { actors: [actor.id], muted: [] })
  const other = store.start(1, { actors: [actor.id], muted: [] })
  const target = chat.leaf!
  assert.throws(() => store.timeline.illustration(other, target, [first], true), { code: 'MESSAGE_NOT_FOUND' })
  assert.throws(() => store.timeline.illustration(chat, target, [first], false), { code: 'CHAT_IMAGE_NOT_FOUND' })
  store.timeline.illustration(chat, target, [first, second, first], true)
  const line = store.timeline.page(chat)[0]!
  assert.deepEqual(line.illustrations, { urls: [first, second], index: 0 })
  assert.equal(line.images, undefined)
  store.timeline.illustration(chat, target, [second], false)
  const copy = await store.files.fork(chat)
  assert.deepEqual(store.timeline.page(copy)[0]?.illustrations, { urls: [first, second], index: 1 })
  store.timeline.illustration(copy, copy.leaf!, [first], false)
  assert.equal(store.timeline.page(chat)[0]?.illustrations?.index, 1)
  store.timeline.removeIllustration(chat, target, second)
  assert.deepEqual(store.timeline.page(chat)[0]?.illustrations, { urls: [first], index: 0 })
  store.timeline.removeIllustration(chat, target, first)
  assert.equal(store.timeline.page(chat)[0]?.illustrations, undefined)
  assert.throws(() => store.timeline.removeIllustration(chat, target, first), { code: 'CHAT_IMAGE_NOT_FOUND' })
  const hidden = store.play.visibility(chat, target, true)
  assert.throws(() => store.timeline.illustration(hidden, target, [first], false), { code: 'MESSAGE_NOT_FOUND' })
})
