import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import type { ImageFeed } from '../shared/image-tasks.ts'
import { pluginManifest } from '../shared/plugins.ts'
import { ChatStore } from '../src/chats/store.ts'
import { actionCard, actionMaterial, imageHistory } from '../src/plugins/image-input.ts'
import { createWorkspace } from '../src/server/workspace.ts'

test('Prompt mode isolates public character details, the selected message and the active world', (t) => {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  t.after(() => store.close())
  const actor = store.characters.create({
    name: 'Robin',
    description: 'PRIVATE',
    scenario: 'PRIVATE',
    publicDescription: 'Diver',
    extensions: { sample_card: { positive: 'PRIVATE' } },
  })
  const world = store.worlds.create('Ocean')
  store.cast.add(world.id, actor.id)
  const shared = store.start(world.id, { actors: [actor.id], muted: [] })
  const start = store.play.append(shared, { kind: 'player', text: 'Shore' }).cursor
  const hidden = store.play.append(start, { kind: 'comment', text: 'PRIVATE' }).cursor
  const past = store.play.append(hidden, { kind: 'player', text: 'Ocean' }).cursor
  const later = store.play.append(past, { kind: 'player', text: 'FUTURE' }).cursor
  const member = store.participants.summary(later)[0]!
  const spec = { label: 'sample', materials: { last: { lines: 10, character: true, scene: true } } }
  const data = actionMaterial(store, later, spec, 'last', member.id, past.leaf!)
  assert.equal(data.character?.description, 'Diver')
  assert.deepEqual(
    data.lines.map((line) => line.text),
    ['Shore', 'Ocean'],
  )
  assert.doesNotMatch(JSON.stringify(data), /PRIVATE|FUTURE/)
  assert.equal(actionCard(store, later, member.id, 'sample_card')?.extension, undefined)
  const chat = store.start(1, { actors: [actor.id], muted: [] })
  const current = store.participants.summary(chat)[0]!
  assert.deepEqual(actionCard(store, chat, current.id, 'sample_card')?.extension, { positive: 'PRIVATE' })
  const url = store.images.add(Buffer.from('R0lGODlhAQABAAAAACwAAAAAAQABAAA=', 'base64'))
  store.generatedImages.append(
    later,
    {
      id: randomUUID(),
      anchorId: past.leaf,
      messageId: past.leaf!,
      pluginId: 'art',
      actionId: 'generate',
      createdAt: 1,
    },
    { value: 'fish', origin: 'command', options: { actor: member.id }, result: { images: [url] } },
  )
  assert.equal(store.generatedImages.gallery(chat, actor.id, 'art', 12).length, 0)
  assert.equal(store.generatedImages.gallery(later, actor.id, 'art', 12).length, 1)
  assert.equal(imageHistory(store, later, 'art')[0]?.value, 'fish')
  assert.deepEqual(imageHistory(store, later, 'another'), [])
  const excluded = store.play.visibility(later, past.leaf!, true)
  assert.equal(store.generatedImages.gallery(excluded, actor.id, 'art', 12).length, 0)
  assert.deepEqual(imageHistory(store, excluded, 'art'), [])
})

test('A separate image plugin defines its own commands, settings, prompts and redraw behavior', async (t) => {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  const workspace = createWorkspace(store)
  t.after(() => workspace.close())
  const card = store.characters.create({ name: 'Sage', greeting: 'Lanterns' })
  const chat = store.start(1, { actors: [card.id], muted: [] })
  const spec = {
    label: 'Caption',
    images: true,
    commands: ['stamp'],
    intercept: { detect: true },
    sources: ['last'],
    materials: { last: { lines: 1 } },
    overrides: ['color'],
    commandSettings: ['color'],
  }
  const manifest = {
    apiVersion: 1,
    id: 'stamps',
    name: 'Stamps',
    version: '1',
    settings: [
      { type: 'boolean', key: 'detect', label: 'Detect', default: false },
      { type: 'text', key: 'color', label: 'Color', default: 'red' },
      { type: 'text', key: 'endpoint', label: 'Address', default: '' },
      { type: 'secret', key: 'token', label: 'Credential', urlKey: 'endpoint' },
    ],
    actions: [{ id: 'print', label: 'Print', placement: 'chat', input: spec }],
  }
  for (const forbidden of ['token', 'endpoint', 'detect']) {
    const unsafe = structuredClone(manifest)
    unsafe.actions[0]!.input.overrides.push(forbidden)
    assert.equal(pluginManifest.safeParse(unsafe).success, false)
    unsafe.actions[0]!.input.overrides.pop()
    unsafe.actions[0]!.input.commandSettings.push(forbidden)
    assert.equal(pluginManifest.safeParse(unsafe).success, false)
  }
  const calls: string[] = []
  const image = store.images.add(Buffer.from('R0lGODlhAQABAAAAACwAAAAAAQABAAA=', 'base64'))
  await workspace.plugins.register(manifest, () => ({
    activate({ imageInput, action }) {
      imageInput('print', (event) => {
        calls.push(String(event.stage))
        if (event.stage === 'trigger') {
          if (event.text === 'blocked') return { kind: 'settings', patch: { detect: true } }
          return event.command ? { kind: 'generate', source: 'last', parameters: { shape: 'oval' } } : { kind: 'skip' }
        }
        return { value: event.repeat ? 'second' : 'first', overrides: { color: 'teal' }, review: !event.repeat }
      })
      action('print', ({ input, overrides }) => {
        assert.equal(input, 'second')
        assert.equal(overrides?.color, 'teal')
        return { images: [image] }
      })
    },
  }))
  await workspace.plugins.update('stamps', { revision: 0, enabled: true, values: {} })
  const trigger = (command?: string, text = 'demo') =>
    workspace.plugins.trigger('stamps', 'print', { command, text }, new AbortController().signal)
  await assert.rejects(trigger(), { code: 'PLUGIN_ACTION_INVALID' })
  await assert.rejects(trigger('other'), { code: 'PLUGIN_ACTION_INVALID' })
  assert.deepEqual(calls, [])
  await assert.rejects(trigger('stamp', 'blocked'), { code: 'PLUGIN_ACTION_INVALID' })
  assert.deepEqual(await trigger('stamp'), { kind: 'generate', source: 'last', parameters: { shape: 'oval' } })
  await workspace.plugins.update('stamps', { revision: 1, enabled: true, values: { detect: true } })
  assert.deepEqual(await trigger(), { kind: 'skip' })
  const root = `http://localhost/api/worlds/1/chats/${chat.id}`
  const start = (data: object) =>
    workspace.app.request(`${root}/plugin-actions/stamps/print/images`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-nobot': '1' },
      body: JSON.stringify({ revision: chat.revision, ...data }),
    })
  assert.equal((await start({ source: 'last', overrides: { endpoint: 'invalid' } })).status, 400)
  assert.equal((await start({ source: 'last' })).status, 202)
  await setImmediate()
  const feed = (await (await workspace.app.request(`${root}/generated-images`)).json()) as ImageFeed
  assert.equal(feed.tasks[0]?.phase, 'review')
  assert.equal(feed.tasks[0]?.value, 'first')
  assert.equal((await start({ input: 'first', repeat: true, retryTicket: feed.tasks[0]?.ticket })).status, 202)
  await setImmediate()
  assert.equal(store.generatedImages.list(chat)[0]?.rounds[0]?.value, 'second')
})

test('Gallery pages include only matching plugin and actor rounds on active branches in this world', async (t) => {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  const workspace = createWorkspace(store)
  t.after(() => workspace.close())
  const a = store.characters.create({ name: 'A' })
  const b = store.characters.create({ name: 'B' })
  const start = () => store.start(1, { actors: [a.id, b.id], muted: [] })
  const first = start()
  const original = store.play.append(first, { kind: 'player', text: 'First' }).cursor
  const later = store.play.append(original, { kind: 'player', text: 'Later' }).cursor
  const second = start()
  const url = store.images.add(Buffer.from('R0lGODlhAQABAAAAACwAAAAAAQABAAA=', 'base64'))
  function add(chat: typeof first, value: string, pluginId = 'art', id = randomUUID(), character = a.id) {
    const actor = store.participants.summary(chat).find((member) => member.characterId === character)!.id
    store.generatedImages.append(
      chat,
      { id, pluginId, actionId: 'draw', anchorId: chat.leaf, createdAt: 1 },
      { value, options: { actor }, result: { images: [url] } },
    )
    return id
  }
  add(original, 'First')
  add(later, 'Discarded')
  store.switchTo(later, original.leaf!, false)
  const group = add(second, 'Second')
  add(second, 'Other actor', 'art', group, b.id)
  add(second, 'Second again', 'art', group)
  add(second, 'Other plugin', 'other')
  add(second, 'Other character', 'art', undefined, b.id)
  const base = `http://localhost/api/worlds/1/chats/${second.id}/generated-images/gallery/${a.id}?plugin=art&limit=1`
  const page = await workspace.app.request(base)
  assert.equal(page.status, 200)
  const rows = (await page.json()) as { rounds: { value: string }[] }[]
  assert.deepEqual(
    rows.flatMap((row) => row.rounds.map((round) => round.value)),
    ['Second', 'Second again'],
  )
  const next = page.headers.get('X-NoBot-Next')
  assert.ok(next)
  add(second, 'Newest')
  const older = await workspace.app.request(`${base}&after=${next}`)
  assert.equal(older.headers.get('X-NoBot-Next'), null)
  assert.deepEqual(
    ((await older.json()) as typeof rows).flatMap((row) => row.rounds.map((round) => round.value)),
    ['First'],
  )
  assert.deepEqual(
    imageHistory(store, second, 'art').map((item) => item.value),
    ['Second again', 'Other character', 'Newest'],
  )
})
