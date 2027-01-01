import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { type TestContext, test } from 'node:test'
import type { DataPermission } from '../shared/plugins.ts'
import { ChatStore } from '../src/chats/store.ts'
import { createWorkspace } from '../src/server/workspace.ts'

async function setup(t: TestContext) {
  const service = createWorkspace(new ChatStore(new DatabaseSync(':memory:')))
  t.after(() => service.close())
  const { store, plugins, app } = service
  const id = 'test-panel'
  const permissions: DataPermission[] = [
    'messages.read',
    'messages.write',
    'preset.read',
    'preset.write',
    'variables.read',
    'variables.write',
    'books.read',
    'books.write',
  ]
  await plugins.register({ id, name: id, apiVersion: 1, version: '1' }, async () => ({
    activate({ panel }) {
      panel({ title: 'Test', html: '<main></main>', permissions })
    },
  }))
  const actor = store.characters.create({ name: 'Alice', greeting: 'Start' })
  const preset = store.prompts.create(store.prompts.get('tavern').preset)
  const chat = store.start(1, { actors: [actor.id], muted: [] }, { promptPreset: preset.id })
  const base = `http://localhost/api/worlds/1/chats/${chat.id}/plugins/${id}`
  async function call(path: string, body: unknown, method = 'POST') {
    return app.request(base + path, {
      method,
      headers: { 'x-nobot': '1', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  }
  const toggle = (revision: number, enabled: boolean) => plugins.update(id, { enabled, revision, values: {} })
  await toggle(0, true)
  const authorize = async (permissions: DataPermission[]) => call('/grants', { revision: 1, permissions })
  const grant = async (keys = permissions) => {
    const r = await authorize(keys)
    assert.equal(r.status, 200)
    return ((await r.json()) as { token: string }).token
  }
  const current = () => store.cursor(chat.id, 1)
  const data = (token: string, op: DataPermission, args: unknown = {}, revision = current().revision) =>
    call('/data', { token, revision, op, args })
  return { actor, store, preset, chat, grant, authorize, call, data, toggle, current, app }
}
test('Plugin grants are restricted by declaration, current chat, explicit revocation and instance lifetime', async (t) => {
  const { store, chat, authorize, grant, data, call, toggle } = await setup(t)
  assert.equal((await authorize(['storage.read'])).status, 400)
  const token = await grant(['messages.read'])
  assert.equal((await data(token, 'messages.read')).status, 200)
  assert.equal((await data(token, 'variables.read')).status, 400)
  assert.equal((await data(token, 'messages.write', [{ id: chat.leaf, text: 'Forbidden' }])).status, 400)
  await call('/grants', { token }, 'DELETE')
  assert.equal((await data(token, 'messages.read')).status, 400)
  const other = await grant()
  store.activate(1, null)
  store.activate(1, chat.id)
  assert.equal((await data(other, 'messages.read')).status, 400)
  const old = await grant()
  await toggle(1, false)
  assert.equal((await data(old, 'messages.read')).status, 400)
})
test('Plugin data follows public branch indices, rejects stale edits and rolls back invalid batches', async (t) => {
  const { store, chat, actor, data, grant } = await setup(t)
  const token = await grant()
  const first = store.variables.update(chat, { characterId: actor.id, name: 'secret', value: 'hidden' })
  const second = store.play.append(first, { kind: 'comment', text: 'private' }).cursor
  const third = store.play.append(second, { kind: 'player', text: 'new' }).cursor
  assert.equal((await data(token, 'messages.read', {}, chat.revision)).status, 409)
  const result = await (await data(token, 'messages.read', { limit: 1 })).json()
  assert.partialDeepStrictEqual(result, { result: { total: 2, messages: [{ index: 1, text: 'new' }] } })
  assert.doesNotMatch(JSON.stringify(result), /private/)
  assert.deepEqual(((await (await data(token, 'variables.read')).json()) as { result: unknown }).result, [])
  assert.equal(
    (
      await data(token, 'messages.write', [
        { id: third.leaf, text: 'edited' },
        { id: second.leaf, text: 'private edit' },
      ])
    ).status,
    400,
  )
  assert.equal(store.timeline.actionMessage(third, third.leaf!).content, 'new')
  store.switchTo(third, first.leaf!)
  assert.equal((await data(token, 'messages.write', [{ id: third.leaf, text: 'other branch' }])).status, 400)
  assert.equal((await data(token, 'variables.write', [{ name: 'x', value: 'bad', characterId: actor.id }])).status, 400)
})
test('Preset edits preserve omitted fields and reject credential fields and stale revisions', async (t) => {
  const { preset, data, grant, store } = await setup(t)
  const token = await grant()
  const patch = { id: preset.id, revision: preset.revision, edits: [{ identifier: 'main', enabled: false }] }
  assert.equal((await data(token, 'preset.write', { ...patch, apiKey: 'private' })).status, 400)
  assert.equal((await data(token, 'preset.write', patch)).status, 200)
  const saved = store.prompts.get(preset.id)
  assert.deepEqual(saved.preset.prompts, preset.preset.prompts)
  assert.equal(saved.preset.order.find((p) => p.identifier === 'main')?.enabled, false)
  assert.equal((await data(token, 'preset.write', patch)).status, 409)
})
test('Only linked books expose public entries, edits use the chat override', async (t) => {
  const { chat, data, grant, store } = await setup(t)
  const token = await grant()
  const book = store.books.create(1, { name: 'Book' }, { entries: [{ constant: true, content: 'start' }] })
  const read = () => data(token, 'books.read', { book: book.id })
  assert.equal((await read()).status, 400)
  const meta = store.books.list(1, chat.id).find((b) => b.id === book.id)!
  store.books.link(1, book.id, meta.revision, chat.id, true)
  const { result } = (await (await read()).json()) as {
    result: { revision: number; entries: { id: string; content: string }[] }
  }
  assert.equal(result.entries[0]?.content, 'start')
  const entry = result.entries[0]!.id
  assert.equal(
    (await data(token, 'books.write', { book: book.id, entry, revision: result.revision, content: 'new' })).status,
    200,
  )
  assert.equal(store.books.entry(1, book.id, entry, chat.id).entry.content, 'new')
  assert.equal(store.books.entry(1, book.id, entry).entry.content, 'start')
})

test('An ordinary message read grant cannot project dialogue or inject a previous turn', async (t) => {
  const { app, chat, grant } = await setup(t)
  const token = await grant(['messages.read'])
  const res = await app.request(`http://localhost/api/worlds/1/chats/${chat.id}/prompt-preview`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-nobot': '1' },
    body: JSON.stringify({
      revision: chat.revision,
      operation: { type: 'ask', text: 'real' },
      browser: { isMobile: false, projection: { tokens: [token], dialogue: { text: 'unexpected' } } },
    }),
  })
  assert.equal(res.status, 400)
})
test('A multi-entry worldbook change is atomic and cannot overwrite a concurrent edit', async (t) => {
  const { store, chat, data, grant } = await setup(t)
  const token = await grant()
  const { id } = store.books.create(
    1,
    { name: 'Book' },
    {
      entries: [
        { constant: true, content: 'one' },
        { constant: true, content: 'two' },
      ],
    },
  )
  const meta = store.books.list(1, chat.id).find((b) => b.id === id)!
  store.books.link(1, id, meta.revision, chat.id, true)
  const snapshot = () => store.books.publicPage(1, id, chat.id, 0)
  const { entries, revision } = snapshot()
  const changes = entries.map((e, i) => ({ entry: e.id, content: `edited ${i}` }))
  const write = () => data(token, 'books.write', { book: id, revision, changes })
  const second = changes[1]!.entry
  changes[1]!.entry = crypto.randomUUID()
  assert.equal((await write()).status, 400)
  assert.deepEqual(snapshot().entries, entries)
  changes[1]!.entry = second
  assert.equal((await write()).status, 200)
  assert.deepEqual(
    snapshot().entries.map((e) => e.content),
    ['edited 0', 'edited 1'],
  )
  assert.equal((await write()).status, 409)
})

test('Changing 64 variables produces a single branch revision and a single change event', async (t) => {
  const { store, chat, current, grant, data } = await setup(t)
  const token = await grant(['variables.write'])
  const events: number[] = []
  store.hooks.on('chat.changed', (e) => events.push(e.revision))
  const changes = Array.from({ length: 64 }, (_, i) => ({ name: `v${i}`, value: String(i) }))
  assert.equal((await data(token, 'variables.write', changes)).status, 200)
  assert.equal(store.variables.read(current()).entries.length, 64)
  assert.deepEqual(events, [chat.revision + 1])
  const tooLarge = changes.map((c) => ({ ...c, value: 'x'.repeat(2000) }))
  assert.equal((await data(token, 'variables.write', tooLarge)).status, 400)
  assert.deepEqual(events, [chat.revision + 1])
  assert.equal(current().revision, chat.revision + 1)
  assert.equal(store.variables.read(current()).entries.find((e) => e.name === 'v1')?.value, '1')
})

test('Preset script source is restricted to a trusted panel while its original preset is bound', async (t) => {
  const service = createWorkspace(new ChatStore(new DatabaseSync(':memory:')))
  t.after(() => service.close())
  const { store, plugins, panels } = service
  const saved = store.prompts.create(store.prompts.get('tavern').preset, {
    scripts: [{ name: 'test', content: 'window.visible = 1' }],
  })
  const chat = store.start(1, { actors: [], muted: [] }, { promptPreset: saved.id })
  const permissions: DataPermission[] = ['preset.read', 'variables.read']
  for (const direct of [false, true]) {
    const id = direct ? 'trusted' : 'untrusted'
    store.pluginSettings.write(id, 0, { enabled: true, values: { retired: 'unused' } })
    await plugins.register(
      { id, apiVersion: 1, name: id, version: '2' },
      async () => ({
        activate({ panel }) {
          panel({ title: 'Script', html: '<main></main>', permissions, start: 'preset' })
        },
      }),
      direct,
    )
    const manifest = plugins.list().find((p) => p.id === id)!
    assert.equal(manifest.active, true)
    assert.deepEqual(manifest.values, {})
    assert.equal(manifest.panel?.start, direct ? 'preset' : undefined)
    assert.throws(() => panels.open(chat, id, 1, permissions, direct ? undefined : saved.id), {
      code: 'PLUGIN_ACCESS_DENIED',
    })
    const { token } = panels.open(chat, id, 1, permissions, direct ? saved.id : undefined)
    const read = (args: unknown) =>
      panels.execute(chat, id, { token, op: 'preset.read', args, revision: chat.revision }).result
    assert.doesNotMatch(JSON.stringify(read({})), /window.visible/)
    if (!direct) {
      assert.throws(() => read({ scripts: true }), { code: 'PLUGIN_ACCESS_DENIED' })
      continue
    }
    assert.match(JSON.stringify(read({ scripts: true })), /window.visible/)
    const next = store.configure(chat, { promptPreset: null })
    assert.throws(() => panels.execute(next, id, { token, op: 'variables.read', args: {}, revision: next.revision }), {
      code: 'PLUGIN_ACCESS_DENIED',
    })
  }
})

test('Panel history references stay within a grant and compare the entire public row including edits', async (t) => {
  const { call, store, chat, grant, current, data } = await setup(t)
  const token = await grant()
  const read = async (key: string, history: string | null, limit = 128) => {
    const response = await call('/data', {
      token: key,
      op: 'messages.read',
      revision: current().revision,
      args: { limit },
      history,
    })
    assert.equal(response.status, 200)
    return (await response.json()) as {
      history: string
      result: { messages: ({ text: string; id: number } | number)[] }
    }
  }
  const first = await read(token, null)
  assert.partialDeepStrictEqual(first.result.messages, [{ text: 'Start' }])
  const second = store.play.append(chat, { kind: 'comment', text: 'private' }).cursor
  store.play.append(second, { kind: 'player', text: 'new' })
  const more = await read(token, first.history)
  assert.partialDeepStrictEqual(more.result.messages, [0, { text: 'new' }])
  assert.doesNotMatch(JSON.stringify(more), /private/)
  const reduced = await read(token, more.history, 1)
  assert.deepEqual(reduced.result.messages, [1])
  store.edit(current(), current().leaf!, 'revised', false)
  const changed = await read(token, reduced.history)
  assert.partialDeepStrictEqual(changed.result.messages, [{ text: 'Start' }, { text: 'revised' }])
  const other = await grant()
  assert.deepEqual((await read(other, changed.history)).result, changed.result)
  assert.deepEqual((await read(token, first.history)).result, changed.result)
  assert.deepEqual(((await (await data(token, 'messages.read')).json()) as { result: unknown }).result, changed.result)
  assert.equal(
    (await call('/data', { op: 'messages.read', token, revision: chat.revision, args: {}, history: changed.history }))
      .status,
    409,
  )
  await call('/grants', { token }, 'DELETE')
  assert.equal(
    (
      await call('/data', {
        op: 'messages.read',
        token,
        revision: current().revision,
        args: {},
        history: changed.history,
      })
    ).status,
    400,
  )
})

test('Worldbook read access exposes scan settings without returning preset prompts or scripts', async (t) => {
  const { data, grant, preset } = await setup(t)
  const token = await grant(['books.read'])
  const r = await data(token, 'books.read', { settings: true })
  assert.equal(r.status, 200)
  const { result } = (await r.json()) as { result: Record<string, unknown> }
  assert.equal(result.scanDepth, preset.preset.scanDepth)
  assert.ok(!('prompts' in result || 'scripts' in result || 'generation' in result))
  assert.equal((await data(await grant(['messages.read']), 'books.read', { settings: true })).status, 400)
})

test('Plugin snapshots require every read permission and one current revision; writes are never batchable', async (t) => {
  const { call, grant, store, chat } = await setup(t)
  const token = await grant(['variables.read', 'books.read'])
  const body = { token, revision: chat.revision, keys: ['variables', 'books'] }
  const result = await call('/snapshot', body)
  assert.equal(result.status, 200)
  assert.deepEqual(await result.json(), { revision: chat.revision, values: [{ anchor: chat.leaf, values: {} }, []] })
  for (const keys of [
    ['books', 'books'],
    ['variables', 'commands.write'],
    ['variables', 'global'],
    ['variables', 'messages'],
  ]) {
    const rejected = await call('/snapshot', { ...body, keys })
    assert.equal(rejected.status, 400)
    assert.ok(!('values' in ((await rejected.json()) as object)))
  }
  store.play.append(chat, { kind: 'player', text: 'change' })
  assert.equal((await call('/snapshot', body)).status, 409)
})
