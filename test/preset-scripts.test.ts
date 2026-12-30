import './setup.ts'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { exportCompletion } from '../shared/prompt-exchange.ts'
import { ChatStore } from '../src/chats/store.ts'
import { importPreset, preparePresetImport } from '../src/prompt/import.ts'
import { presetScripts } from '../src/prompt/scripts.ts'
import type { PresetRecord } from '../src/prompt/store.ts'
import { ChatSession } from '../src/runtime/session.ts'
import { createWorkspace } from '../src/server/workspace.ts'

const script = (name: string) => ({
  type: 'script',
  enabled: true,
  name,
  content: `throw Error('script-only-${name}')`,
})
const source = {
  main_prompt: 'Welcome',
  extensions: {
    tavern_helper: {
      scripts: [
        script('one'),
        { type: 'folder', scripts: [{ ...script('off'), enabled: false }, script('two')] },
        { type: 'folder', enabled: false, children: [script('hidden')] },
        { ...script('empty'), content: '  ' },
        { type: 'script', content: 'script-only-missing-enabled' },
        null,
      ],
    },
  },
}

test('Import preserves disabled scripts separately from the preset and its report', () => {
  const { scripts, report, preset } = preparePresetImport({ type: 'preset', version: 1, data: source })
  assert.deepEqual(
    scripts.filter((s) => s.enabled !== false).map((s) => s.name),
    ['one', 'two'],
  )
  assert.equal(scripts.length, 5)
  assert.equal(report.scriptsBlocked, 2)
  assert.ok(report.applied.includes('extensions.tavern_helper.scripts'))
  assert.doesNotMatch(JSON.stringify([report, preset, importPreset(source), exportCompletion(preset)]), /script-only/)
  const merge = preparePresetImport(source, undefined, undefined, true, { preset, replace: true, useOrder: true })
  assert.deepEqual(merge.scripts, [])
  assert.doesNotMatch(JSON.stringify(merge), /script-only/)
})

test('Limits bound script count, UTF-8 storage and folder nesting', () => {
  const read = (scripts: unknown[]) => presetScripts({ tavern_helper: { scripts } })
  assert.equal(read(Array(35).fill(script('x'))).skipped, 3)
  const oversize = { ...script('large'), content: '例'.repeat(3_000_000) }
  const filtered = read([oversize, script('small')])
  assert.equal(filtered.skipped, 1)
  assert.equal(filtered.scripts[0]?.name, 'small')
  let nested: unknown = script('deep')
  for (let i = 0; i < 1000; i++) nested = { type: 'folder', scripts: [nested] }
  assert.deepEqual(read([nested]), { scripts: [], skipped: 1 })
})

test('Scripts remain private on edit, copy only on request at the current revision and cascade on removal', async (t) => {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  const service = createWorkspace(store)
  t.after(() => service.close())
  async function send(path: string, method: string, body: unknown, status: number) {
    const response = await service.app.request(`http://localhost/api/prompt-presets${path}`, {
      method,
      headers: { 'content-type': 'application/json', 'x-nobot': '1' },
      body: JSON.stringify(body),
    })
    const raw = await response.text()
    assert.doesNotMatch(raw, /script-only/)
    assert.equal(response.status, status)
    return JSON.parse(raw) as PresetRecord
  }
  const { id, revision, preset, scripts } = await send('/import', 'POST', { source }, 201)
  assert.equal(scripts, 5)
  assert.equal(store.prompts.list().find((entry) => entry.id === id)?.scripts, 5)
  const expected = preparePresetImport(source).scripts
  assert.deepEqual(store.prompts.scripts(id), expected)
  const edited = await send(`/${id}`, 'PUT', { revision, preset: { ...preset, name: 'Edited' } }, 200)
  assert.equal(edited.scripts, 5)
  assert.deepEqual(store.prompts.scripts(id), expected)
  const count = store.prompts.list().length
  await send('', 'POST', { ...preset, copyFrom: { id, revision } }, 409)
  assert.equal(store.prompts.list().length, count)
  const copy = await send('', 'POST', { ...preset, copyFrom: { id, revision: edited.revision } }, 201)
  assert.deepEqual(store.prompts.scripts(copy.id), expected)
  assert.equal((await send('', 'POST', preset, 201)).scripts, 0)
  await send('', 'POST', { ...preset, scripts: expected }, 400)
  store.prompts.remove(id, edited.revision)
  assert.deepEqual(store.prompts.scripts(id), [])
  assert.deepEqual(store.prompts.scripts(copy.id), expected)
  const chat = store.start(1, { actors: [], muted: [] }, { promptPreset: copy.id })
  const preview = new ChatSession(store, chat).preview('compatible/demo', { type: 'ask', text: 'Hello' })
  assert.doesNotMatch(JSON.stringify([preview, store.prompts.list(), store.prompts.get(copy.id)]), /script-only/)
})

test('Script bindings track world inheritance, explicit chat choices and edits without loading the preset', (t) => {
  const db = new DatabaseSync(':memory:')
  const store = new ChatStore(db)
  t.after(() => store.close())
  const { preset, scripts } = preparePresetImport(source)
  const saved = store.prompts.create(preset, { scripts })
  const plain = store.prompts.create(preset)
  const world = store.worlds.get(1)
  let chat = store.start(world.id, { actors: [], muted: [] })
  const binding = () => store.prompts.scriptBinding(chat)
  assert.equal(binding(), undefined)
  store.prompts.setWorldPreset(world.id, saved.id, world.updatedAt)
  assert.deepEqual(binding(), { id: saved.id, revision: 1, scripts: 2 })
  assert.equal(store.prompts.scriptBinding({ ...chat, worldId: 999 }), undefined)
  chat = store.configure(chat, { promptPreset: 'tavern' })
  assert.equal(binding(), undefined)
  chat = store.configure(chat, { promptPreset: plain.id })
  assert.equal(binding(), undefined)
  chat = store.configure(chat, { promptPreset: null })
  store.prompts.update(saved.id, saved.revision, { ...preset, name: 'New name' })
  const read = t.mock.method(store.prompts, 'get')
  const load = t.mock.method(store.prompts, 'scripts')
  assert.deepEqual(binding(), { id: saved.id, revision: 2, scripts: 2 })
  assert.equal(read.mock.callCount(), 0)
  assert.equal(load.mock.callCount(), 0)
})
