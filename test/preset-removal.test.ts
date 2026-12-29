import './setup.ts'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { type TestContext, test } from 'node:test'
import { ChatStore } from '../src/chats/store.ts'
import { preparePresetImport } from '../src/prompt/import.ts'
import { createWorkspace } from '../src/server/workspace.ts'

const roster = { actors: [], muted: [] }

function fixture(t: TestContext) {
  const db = new DatabaseSync(':memory:')
  const store = new ChatStore(db)
  const service = createWorkspace(store)
  t.after(() => service.close())
  const { preset, scripts } = preparePresetImport({
    name: 'Source',
    main_prompt: 'private instructions',
    extensions: {
      tavern_helper: { scripts: [{ type: 'script', enabled: true, name: 'helper', content: 'private script' }] },
      regex_scripts: [{ id: 'test', placement: [2], findRegex: '/hello/g', replaceString: 'hi', markdownOnly: true }],
    },
  })
  const source = store.prompts.create(preset, { scripts })
  const target = store.prompts.create({ ...preset, name: 'Target' }, { scripts })
  const ref = ({ id, revision }: typeof source) => ({ id, revision })
  const url = (id: string) => `http://localhost/api/prompt-presets/${id}`
  const remove = (body: unknown, id = source.id) =>
    service.app.request(url(id), {
      method: 'DELETE',
      headers: { 'x-nobot': '1', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  async function preview() {
    const response = await service.app.request(`${url(source.id)}/removal`)
    assert.equal(response.status, 200)
    const text = await response.text()
    assert.doesNotMatch(text, /private instructions|private script|private chat/)
    return JSON.parse(text) as { revision: number; token: string; worlds: number; chats: number; inherited: number }
  }
  async function confirm(replacement: ReturnType<typeof ref> | null) {
    const { token, revision } = await preview()
    const response = await remove({ token, revision, replacement })
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { ok: true })
  }
  return { db, store, source, target, ref, preview, remove, confirm }
}

test('Deleting a preset replaces effective references across worlds without changing the selected branch', async (t) => {
  const { db, store, source, target, ref, preview, confirm } = fixture(t)
  const world = store.worlds.create('Another world')
  store.prompts.setWorldPreset(world.id, source.id, world.updatedAt)
  const inherited = store.start(world.id, roster, { title: 'private chat' })
  const override = store.start(world.id, roster, { promptPreset: 'tavern' })
  const actor = store.characters.create({ name: 'A', greeting: 'hello' })
  const direct = store.start(1, { actors: [actor.id], muted: [] }, { promptPreset: source.id })
  const history = store.timeline.page(direct).map((m) => [m.id, m.content])
  assert.ok(direct.leaf)
  const regex = store.regex.list(direct)
  store.regex.selectPreset(direct, regex.revision, source.id, regex.preset!.fingerprint, [0])
  const docs = store.variables.documents
  for (const chat of [direct, inherited]) {
    docs.update(chat, 'preset', docs.read(chat, 'preset').token, { name: 'scene', value: 'old' })
  }
  docs.update(direct, 'world', docs.read(direct, 'world').token, { name: 'scene', value: 'kept' })
  assert.partialDeepStrictEqual(await preview(), { worlds: 1, chats: 2, inherited: 1, revision: source.revision })
  await confirm(ref(target))

  assert.equal(store.prompts.worldPreset(world.id), target.id)
  assert.equal(store.options(inherited).promptPreset, null)
  assert.equal(store.prompts.scriptBinding(inherited)?.id, target.id)
  assert.deepEqual(store.cursor(override.id, world.id), override)
  assert.equal(store.options(override).promptPreset, 'tavern')
  const kept = store.cursor(direct.id, 1)
  assert.equal(kept.leaf, direct.leaf)
  assert.equal(kept.revision, direct.revision + 1)
  assert.equal(store.options(kept).promptPreset, target.id)
  assert.deepEqual(
    store.timeline.page(kept).map((m) => [m.id, m.content]),
    history,
  )
  assert.deepEqual(store.prompts.scripts(source.id), [])
  assert.equal(store.prompts.scripts(target.id).length, 1)
  assert.equal(db.prepare('SELECT 1 FROM preset_regex').get(), undefined)
  assert.equal(db.prepare("SELECT 1 FROM variable_documents WHERE scope='preset'").get(), undefined)
  assert.deepEqual(docs.read(kept, 'world').values, { scene: 'kept' })
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
})

test('System defaults are chosen per world and an explicit chat binding stays explicit', async (t) => {
  const { store, source, target, confirm } = fixture(t)
  const world = store.worlds.create('Story')
  store.prompts.setWorldPreset(1, target.id, store.worlds.get(1).updatedAt)
  store.prompts.setWorldPreset(world.id, source.id, world.updatedAt)
  const local = store.start(1, roster, { promptPreset: source.id })
  const direct = store.start(world.id, roster, { promptPreset: source.id })
  const following = store.start(world.id, roster)
  await confirm(null)
  assert.equal(store.prompts.worldPreset(1), target.id)
  assert.equal(store.prompts.worldPreset(world.id), 'world')
  assert.equal(store.options(local).promptPreset, 'tavern')
  assert.equal(store.options(direct).promptPreset, 'world')
  assert.equal(store.options(following).promptPreset, null)
})

test('A stale preview cannot redirect a different chat, replace with an edited preset or remove a built-in', async (t) => {
  const { store, source, target, remove, preview, ref } = fixture(t)
  const first = store.start(1, roster, { promptPreset: source.id })
  assert.equal((await remove({ revision: source.revision })).status, 409)
  const { revision, token } = await preview()
  store.configure(first, { promptPreset: null })
  const second = store.start(1, roster, { promptPreset: source.id })
  assert.equal((await remove({ revision, token, replacement: ref(target) })).status, 409)
  const current = await preview()
  const request = { revision: current.revision, token: current.token }
  store.prompts.update(target.id, target.revision, { ...target.preset, name: 'Changed' })
  assert.equal((await remove({ ...request, replacement: ref(target) })).status, 409)
  assert.equal((await remove({ ...request, replacement: ref(source) })).ok, false)
  assert.equal((await remove({ ...request, replacement: null }, 'tavern')).ok, false)
  assert.equal(store.prompts.get('tavern').builtin, true)
  assert.deepEqual(store.cursor(second.id, 1), second)
  assert.equal(store.options(second).promptPreset, source.id)
  assert.equal(store.prompts.get(source.id).revision, revision)
})

test('A busy inheriting chat prevents the entire replacement until it is idle', async (t) => {
  const { store, source, remove, preview, ref, confirm } = fixture(t)
  store.prompts.setWorldPreset(1, source.id, store.worlds.get(1).updatedAt)
  const direct = store.start(1, roster, { promptPreset: source.id })
  const following = store.start(1, roster)
  const { token, revision } = await preview()
  const replacement = ref(store.prompts.get('world'))
  const busy = t.mock.method(store.files, 'removing', (chat: typeof following) => chat.id === following.id)
  assert.equal((await remove({ revision, token, replacement })).status, 409)
  assert.equal(store.prompts.worldPreset(1), source.id)
  assert.equal(store.options(direct).promptPreset, source.id)
  busy.mock.restore()
  await confirm(replacement)
  assert.equal(store.prompts.worldPreset(1), 'world')
  assert.equal(store.options(direct).promptPreset, 'world')
  assert.equal(store.options(following).promptPreset, null)
})

test('A failed final delete rolls back all bindings and emits no change events', async (t) => {
  const { db, store, source, target, remove, preview, ref } = fixture(t)
  store.prompts.setWorldPreset(1, source.id, store.worlds.get(1).updatedAt)
  const world = store.worlds.get(1)
  const chat = store.start(1, roster, { promptPreset: source.id })
  const events: unknown[] = []
  for (const event of ['chat.changed', 'preset.bound', 'preset.changed'] as const)
    store.hooks.on(event, (e) => events.push(e))
  const { revision, token } = await preview()
  db.exec('CREATE TRIGGER deny_removal BEFORE DELETE ON prompt_presets BEGIN SELECT RAISE(IGNORE); END;')
  const result = await remove({ revision, token, replacement: ref(target) })
  assert.equal(result.status, 409)
  assert.deepEqual(store.worlds.get(1), world)
  assert.equal(store.prompts.worldPreset(1), source.id)
  assert.deepEqual(store.cursor(chat.id, 1), chat)
  assert.equal(store.options(chat).promptPreset, source.id)
  assert.equal(store.prompts.scripts(source.id).length, 1)
  assert.deepEqual(events, [])
})
