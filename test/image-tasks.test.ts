import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { type TestContext, test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import type { ImageFeed, ImageTask } from '../shared/image-tasks.ts'
import { ChatStore } from '../src/chats/store.ts'
import type { ActionHandler } from '../src/plugins/actions.ts'
import { createWorkspace } from '../src/server/workspace.ts'

async function fixture(t: TestContext, review = false) {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  const backend = createWorkspace(store)
  t.after(() => backend.close())
  const actor = store.characters.create({ name: 'Robin', greeting: 'A quiet lake' })
  const chat = store.start(1, { actors: [actor.id], muted: [] })
  const url = store.images.add(Buffer.from('R0lGODlhAQABAAAAACwAAAAAAQABAAA=', 'base64'))
  const gate = Promise.withResolvers<void>()
  const entered = Promise.withResolvers<AbortSignal>()
  const input = { label: 'Prompt', images: true, sources: ['raw', 'scene'], rewrite: 'Describe this scene.' }
  await backend.plugins.register(
    {
      apiVersion: 1,
      id: 'studio',
      name: 'Studio',
      version: '1',
      actions: [
        { id: 'draw', placement: 'chat', label: 'Draw', input },
        { id: 'illustrate', placement: 'message', label: 'Illustrate', input },
      ],
    },
    () => ({
      activate({ action, imageInput }) {
        if (review) imageInput('draw', ({ value }) => ({ value, review: true }))
        const render: ActionHandler = async ({ input, signal }) => {
          entered.resolve(signal)
          // Even if a plugin does not respond to cancellation, a late result must not be written back.
          await gate.promise
          return input === 'failure' ? 'HTTP 400' : { images: [url] }
        }
        action('draw', render)
        action('illustrate', render)
      },
    }),
  )
  await backend.plugins.update('studio', { revision: 0, enabled: true, values: {} })
  const call = (path: string, method = 'GET', body?: object, id = chat.id) =>
    backend.app.request(`http://localhost/api/worlds/1/chats/${id}/${path}`, {
      method,
      headers: { 'content-type': 'application/json', 'x-nobot': '1' },
      body: JSON.stringify(body),
    })
  async function feed(id = chat.id) {
    const response = await call('generated-images', 'GET', undefined, id)
    assert.equal(response.status, 200)
    return (await response.json()) as ImageFeed
  }
  async function start(body: object, action = 'draw') {
    const response = await call(`plugin-actions/studio/${action}/images`, 'POST', {
      revision: store.cursor(chat.id, 1).revision,
      ...body,
    })
    assert.equal(response.status, 202)
    return (await response.json()) as ImageTask
  }
  return { store, backend, chat, actor, feed, start, call, gate, entered, url }
}

test('The image feed survives new chat turns and keeps the original anchor and prompt', {
  timeout: 5000,
}, async (t) => {
  const { store, chat, feed, start, call, gate, entered, url } = await fixture(t)
  const task = await start({ source: 'raw' })
  await entered.promise
  const next = store.play.append(chat, { kind: 'player', text: 'Next turn' }).cursor
  assert.equal((await feed()).tasks[0]?.ticket, task.ticket)
  assert.equal((await feed()).images.length, 0)
  gate.resolve()
  await setImmediate()
  const { tasks, images } = await feed()
  assert.deepEqual(tasks, [])
  assert.equal(images.length, 1)
  const saved = images[0]!
  assert.equal(saved.anchorId, chat.leaf)
  assert.equal(saved.messageId, undefined)
  assert.equal(saved.rounds[0]?.value, 'A quiet lake')
  assert.deepEqual(saved.rounds[0]?.result.images, [url])
  await start({ id: saved.id, input: 'Moonlight' })
  await setImmediate()
  const updated = (await feed()).images[0]!
  assert.equal(updated.index, 1)
  assert.equal(updated.rounds[1]?.value, 'Moonlight')
  assert.equal((await call(`generated-images/${saved.id}`, 'PUT', { index: 0 })).status, 200)
  assert.equal((await feed()).images[0]?.index, 0)
  assert.deepEqual(store.cursor(chat.id, 1), next)
  assert.equal((await call(`generated-images/${saved.id}`, 'DELETE')).status, 200)
  assert.deepEqual((await feed()).images, [])
})

test('Only the originating chat can cancel a pending illustration and late completion is ignored', {
  timeout: 5000,
}, async (t) => {
  const { store, chat, actor, call, start, gate, entered, feed } = await fixture(t)
  const other = store.start(1, { actors: [actor.id], muted: [] })
  const body = { revision: chat.revision, messageId: chat.leaf, input: 'Lake' }
  const task = await start(body, 'illustrate')
  const signal = await entered.promise
  const path = `generated-images/tasks/${task.ticket}`
  assert.deepEqual(await feed(other.id), { images: [], tasks: [] })
  await call(path, 'DELETE', undefined, other.id)
  assert.equal(signal.aborted, false)
  assert.equal((await call('plugin-actions/studio/illustrate/images', 'POST', body)).status, 409)
  assert.equal((await call(path, 'DELETE')).status, 200)
  assert.equal(signal.aborted, true)
  gate.resolve()
  await setImmediate()
  assert.deepEqual(await feed(), { images: [], tasks: [] })
})

test('Failed redraws keep the saved illustration and can be dismissed separately', async (t) => {
  const { chat, call, start, gate, feed } = await fixture(t)
  gate.resolve()
  await start({ messageId: chat.leaf, input: 'A field' }, 'illustrate')
  await setImmediate()
  const initial = await feed()
  assert.equal(initial.images[0]?.messageId, chat.leaf)
  const task = await start({ messageId: chat.leaf, input: 'failure' }, 'illustrate')
  await setImmediate()
  const { tasks, images } = await feed()
  assert.deepEqual(images, initial.images)
  assert.equal(tasks[0]?.id, initial.images[0]?.id)
  assert.equal(tasks[0]?.phase, 'failed')
  assert.equal(tasks[0]?.error, 'HTTP 400')
  await call(`generated-images/tasks/${task.ticket}`, 'DELETE')
  assert.deepEqual(await feed(), initial)
})

test('A scene is refined once before rendering and a failed rewrite never sends the source to the image service', async (t) => {
  const { backend, feed, start, gate } = await fixture(t)
  gate.resolve()
  const prepare = backend.plugins.prepare.bind(backend.plugins)
  const rewrite = Promise.withResolvers<string>()
  const prompts: string[] = []
  t.mock.method(backend.plugins, 'prepare', async (...args: Parameters<typeof prepare>) => {
    const request = args[6]
    if ('source' in request) return prepare(...args)
    prompts.push(request.rewrite)
    if (prompts.length === 1) throw new Error('Private upstream error')
    return rewrite.promise
  })
  const render = t.mock.method(backend.plugins, 'execute')
  await start({ source: 'scene' })
  await setImmediate()
  const failed = await feed()
  assert.equal(failed.tasks[0]?.phase, 'failed')
  assert.doesNotMatch(failed.tasks[0]?.error ?? '', /Private upstream error/)
  assert.equal(render.mock.callCount(), 0)
  const task = await start({ source: 'scene' })
  await setImmediate()
  assert.equal((await feed()).tasks.find((item) => item.ticket === task.ticket)?.phase, 'rewrite')
  rewrite.resolve('Moonlit lake')
  await setImmediate()
  assert.deepEqual(prompts, ['A quiet lake', 'A quiet lake'])
  assert.equal(render.mock.callCount(), 1)
  assert.equal((await feed()).images[0]?.rounds[0]?.value, 'Moonlit lake')
})

test('Media cleanup cannot overlap a running image task', async (t) => {
  const { backend, start, entered, gate } = await fixture(t)
  const preview = await backend.store.storage.preview()
  await start({ input: 'painting' })
  await entered.promise
  try {
    const result = await backend.app.request('http://localhost/api/storage', {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ticket: preview.ticket }),
    })
    assert.equal(result.status, 409)
  } finally {
    gate.resolve()
    await setImmediate()
  }
})

test('Reviews consume no execution slots and deletion retires outstanding tickets', async (t) => {
  const { backend, chat, start, feed, store, actor } = await fixture(t, true)
  for (let i = 0; i < 9; i++) await start({ input: 'draft' })
  await setImmediate()
  assert.equal((await feed()).tasks.filter((t) => t.phase === 'review').length, 9)
  assert.equal(backend.jobs.activity.running('image'), false)
  const next = store.start(1, { actors: [actor.id], muted: [] })
  const res = await backend.app.request(`http://localhost/api/worlds/1/chats/${chat.id}`, {
    method: 'DELETE',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ revision: chat.revision }),
  })
  assert.equal(res.status, 200)
  assert.deepEqual(backend.jobs.activity.list(), [])
  const response = await backend.app.request(
    `http://localhost/api/worlds/1/chats/${next.id}/plugin-actions/studio/draw/images`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ revision: next.revision, input: 'new' }),
    },
  )
  assert.equal(response.status, 202)
})
test('Approving an old ticket cannot execute an updated plugin', async (t) => {
  const { start, call, backend, chat, feed } = await fixture(t, true)
  const job = await start({ input: 'draft' })
  await setImmediate()
  await backend.plugins.update('studio', { enabled: true, revision: 1, values: {} })
  assert.equal((await feed()).tasks.length, 0)
  const res = await call('plugin-actions/studio/draw/images', 'POST', {
    revision: chat.revision,
    retryTicket: job.ticket,
    input: 'draft',
    edited: true,
  })
  assert.equal(res.status, 409)
})

test('An interrupted action cannot keep a chat busy after its owner disappears', async (t) => {
  const { backend, chat, call, entered, gate } = await fixture(t)
  const response = call('plugin-actions/studio/draw', 'POST', {
    revision: chat.revision,
    input: 'not part of activity',
  })
  const signal = await entered.promise
  const [current] = backend.jobs.activity.list()
  assert.equal(current?.kind, 'action')
  assert.doesNotMatch(JSON.stringify(current), /not part/)
  backend.jobs.forgetChat(chat)
  assert.ok(signal.aborted)
  gate.resolve()
  assert.equal((await response).status, 400)
  assert.deepEqual(backend.jobs.activity.list(), [])
})
test('A rolled back navigation leaves no marker, a committed checkpoint is distinct from a new message', async (t) => {
  const { store, chat } = await fixture(t)
  const next = store.play.append(chat, { kind: 'player', text: 'Later' }).cursor
  assert.throws(
    () =>
      store.transaction(() => {
        store.switchTo(next, chat.leaf!, false)
        throw Error('abort')
      }),
    /abort/,
  )
  assert.equal(store.navigation(next), undefined)
  const selected = store.switchTo(next, chat.leaf!, false).cursor
  assert.deepEqual(store.navigation(selected), { kind: 'branch', revision: selected.revision })
  const mark = store.play.mark(selected, 'return')
  const later = store.switchTo(mark.cursor, next.leaf!, false).cursor
  const restored = store.play.open(later, mark.id)
  assert.deepEqual(store.navigation(restored), { kind: 'checkpointOpened', revision: restored.revision })
})

test('An earlier message supplies the same material to the editor and the image request', async (t) => {
  const { store, chat, call, start, feed, gate } = await fixture(t)
  const now = store.play.append(chat, { kind: 'player', text: 'FUTURE' }).cursor
  const res = await call('plugin-actions/studio/illustrate/prepare', 'POST', {
    revision: now.revision,
    messageId: chat.leaf,
    task: { source: 'raw' },
  })
  assert.deepEqual(await res.json(), { text: 'A quiet lake' })
  gate.resolve()
  await start({ source: 'raw', messageId: chat.leaf }, 'illustrate')
  await setImmediate()
  assert.equal((await feed()).images[0]!.rounds[0]!.value, 'A quiet lake')
})

test('A bounded image page omits prompts, parameters and unselected media but preserves editable detail', async (t) => {
  const { store, chat, call, url } = await fixture(t)
  const sample = { value: 'x'.repeat(1100), options: {}, result: { images: [url], generationText: 'a'.repeat(1200) } }
  for (let i = 0; i < 100; i++) {
    const entry = { id: randomUUID(), pluginId: 'art', actionId: 'paint', anchorId: chat.leaf, createdAt: i }
    for (let r = 0; r < 4; r++) store.generatedImages.append(chat, entry, sample)
  }
  const legacy = await (await call('generated-images')).text()
  const page = await (await call('generated-images?from=0')).text()
  assert.ok(Buffer.byteLength(page) < Buffer.byteLength(legacy) / 15)
  assert.doesNotMatch(page, /generationText|options|rounds|xxxxxxxx/)
  const items = JSON.parse(page).images
  assert.equal(items.length, 100)
  assert.equal(items[0].count, 4)
  const detail = (await (await call(`generated-images/${items[0].id}`)).json()) as { rounds: unknown[] }
  assert.equal(detail.rounds.length, 4)
  const latest = store.play.append(chat, { kind: 'player', text: 'Next' }).cursor
  assert.equal(store.generatedImages.page(latest, latest.leaf!).length, 0)
  assert.equal(store.generatedImages.page(latest, 0, latest.leaf!).length, 100)
})
