import './setup.ts'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { cardScriptPermissions, presetRunnerId } from '../shared/plugins.ts'
import { exportCompletion } from '../shared/prompt-exchange.ts'
import { ChatStore } from '../src/chats/store.ts'
import { registerScripts } from '../src/plugins/scripts.ts'
import { preparePresetImport } from '../src/prompt/import.ts'
import type { ScriptSource } from '../src/prompt/script-sources.ts'
import { createWorkspace } from '../src/server/workspace.ts'

const script = {
  type: 'script',
  id: 'panel',
  name: 'Panel',
  enabled: true,
  info: 'Details',
  content: 'window.cardOnly = 1',
  button: { enabled: true, buttons: [{ name: 'View', visible: true }] },
  data: { config: { open: false } },
  export_with: { data: true, button: true },
}
const extensions = { tavern_helper: { scripts: [script, { ...script, id: 'disabled', enabled: false }] } }

test('A card can run on the builtin preset only after chat-local approval with read-only access', async (t) => {
  const service = createWorkspace(new ChatStore(new DatabaseSync(':memory:')))
  t.after(() => service.close())
  const { store, panels, plugins } = service
  await registerScripts(plugins)
  await plugins.update(presetRunnerId, { revision: 0, enabled: true, values: {} })
  const actor = store.characters.create({ name: 'Actor', extensions })
  const roster = { actors: [actor.id], muted: [] }
  const other = store.start(1, roster)
  const { id } = store.start(1, roster)
  const cursor = () => store.cursor(id, 1)
  const sources = store.prompts.sources
  const binding = () => sources.binding(cursor())
  async function request(item?: ScriptSource, enabled = ['panel'], status = 200) {
    const response = await service.app.request(
      `http://localhost/api/worlds/1/chats/${id}/script-sources`,
      item
        ? {
            method: 'PUT',
            headers: { 'content-type': 'application/json', 'x-nobot': '1' },
            body: JSON.stringify({
              kind: item.kind,
              id: item.id,
              fingerprint: item.fingerprint,
              revision: cursor().revision,
              trusted: true,
              enabled,
            }),
          }
        : {},
    )
    const text = await response.text()
    assert.equal(response.status, status, text)
    assert.doesNotMatch(text, /cardOnly/)
    return JSON.parse(text) as { sources: ScriptSource[]; revision: number }
  }
  const initial = (await request()).sources[0]!
  assert.equal(initial.trusted, false)
  assert.deepEqual(
    initial.scripts.map((x) => [x.id, x.enabled]),
    [
      ['panel', true],
      ['disabled', false],
    ],
  )
  assert.equal(binding(), undefined)
  const approved = await request(initial)
  assert.equal(approved.revision, cursor().revision)
  assert.equal(sources.binding(other), undefined)
  const current = binding()!
  assert.equal(current.restricted, true)
  assert.equal(current.scripts, 1)
  assert.throws(() => panels.open(cursor(), presetRunnerId, 1, ['messages.write'], current.id), {
    code: 'PLUGIN_ACCESS_DENIED',
  })
  const { token } = panels.open(cursor(), presetRunnerId, 1, [...cardScriptPermissions], current.id)
  const read = () =>
    panels.execute(cursor(), presetRunnerId, {
      token,
      op: 'preset.read',
      args: { scripts: true },
      revision: cursor().revision,
    })
  assert.match(JSON.stringify(read().result), /cardOnly/)
  const channel = panels.openPrompt(cursor(), presetRunnerId, token)
  assert.ok(channel)
  await request(initial, ['disabled'], 409)
  await request(approved.sources[0]!, ['disabled'])
  assert.notEqual(binding()?.id, current.id)
  assert.throws(read, { code: 'PLUGIN_ACCESS_DENIED' })
  assert.equal(sources.load(cursor(), binding()!.id)[0]!.id, 'disabled')
  store.characters.update(actor.id, { description: 'New description' })
  assert.equal(binding()?.scripts, 1)
  store.characters.update(actor.id, {
    extensions: { tavern_helper: { scripts: [{ ...script, content: 'window.changed = 2' }] } },
  })
  assert.equal(binding(), undefined)
  assert.equal(sources.list(cursor())[0]!.trusted, false)
})

test('Group scripts retain per-source identities and preset metadata across export and selection', (t) => {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  t.after(() => store.close())
  const { scripts, preset } = preparePresetImport({ main_prompt: 'Welcome', extensions })
  const saved = store.prompts.create(preset, { scripts })
  assert.deepEqual(preparePresetImport(exportCompletion(preset, store.prompts.scripts(saved.id))).scripts, scripts)
  const a = store.characters.create({
    name: 'A',
    extensions: { tavern_helper: Object.entries(extensions.tavern_helper) },
  })
  const b = store.characters.create({
    name: 'B',
    extensions: { TavernHelper_scripts: [{ type: 'folder', value: [{ ...script, buttons: script.button.buttons }] }] },
  })
  const chat = store.start(1, { actors: [b.id, a.id], muted: [] }, { promptPreset: saved.id })
  const sources = store.prompts.sources
  const all = sources.list(chat)
  assert.deepEqual(
    all.map((s) => s.name),
    [preset.name, 'B', 'A'],
  )
  for (const { kind, id, fingerprint } of all) {
    sources.select(chat, {
      kind,
      id,
      fingerprint,
      revision: chat.revision,
      trusted: true,
      enabled: [kind === 'preset' ? 'disabled' : 'panel'],
    })
  }
  const bound = sources.binding(chat)!
  assert.equal(bound.scripts, 3)
  const loaded = sources.load(chat, bound.id)
  assert.deepEqual(
    loaded.map((s) => [s.source.id, s.id]),
    [
      [saved.id, 'disabled'],
      [b.id, 'panel'],
      [a.id, 'panel'],
    ],
  )
  assert.deepEqual(loaded[0]!.data, script.data)
  assert.deepEqual(loaded[0]!.button, script.button)
  assert.deepEqual(loaded[1]!.button, script.button)
  const changed = store.configure(chat, {}, { player: null, actors: [a.id], muted: [] })
  assert.equal(sources.binding(changed)?.scripts, 2)
  assert.throws(() => sources.load(changed, bound.id), { code: 'PLUGIN_ACCESS_DENIED' })
})
