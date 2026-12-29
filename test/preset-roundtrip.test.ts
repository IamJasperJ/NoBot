import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { type TestContext, test } from 'node:test'
import { exportCompletion, presetArchive } from '../shared/prompt-exchange.ts'
import { ChatStore } from '../src/chats/store.ts'
import { loreSettings } from '../src/lore/settings.ts'
import { importPreset, preparePresetImport } from '../src/prompt/import.ts'
import type { PresetRecord } from '../src/prompt/store.ts'
import { ChatSession } from '../src/runtime/session.ts'
import { createWorkspace } from '../src/server/workspace.ts'

const order = (...ids: string[]) => ids.map((identifier) => ({ identifier, enabled: true }))
const scan = {
  world_info_depth: 11,
  world_info_recursive: false,
  world_info_budget: 12,
  world_info_match_whole_words: false,
  world_info_include_names: false,
  world_info_case_sensitive: true,
  world_info_min_activations: 0,
  world_info_min_activations_depth_max: 17,
  world_info_use_group_scoring: true,
  world_info_character_strategy: 2,
  world_info_max_recursion_steps: 4,
  world_info_budget_cap: 1200,
}
const source = {
  name: 'Export test',
  temperature: 0.65,
  top_k: 12,
  custom_url: 'private-source',
  custom_include_headers: 'secret-value',
  world_info_settings: { ...scan, world_info: { globalSelect: ['private-book'] } },
  prompts: [
    { identifier: 'main', content: 'Test' },
    { identifier: 'note', content: 'Sample' },
    { identifier: 'chatHistory', marker: true },
  ],
  prompt_order: [
    { character_id: 100001, order: order('main', 'chatHistory') },
    { character_id: 23, order: order('main', 'note', 'worldInfoBefore', 'chatHistory') },
  ],
  extensions: {
    regex_scripts: [
      { placement: [1], findRegex: 'Demo', replaceString: 'Sample', disabled: false, scriptName: 'Test' },
    ],
    tavern_helper: { scripts: [{ type: 'script', name: 'Example', content: 'window.payloadMarker=1', enabled: true }] },
  },
}
function setup(t: TestContext) {
  const db = new DatabaseSync(':memory:')
  const store = new ChatStore(db)
  const service = createWorkspace(store)
  t.after(() => service.close())
  const post = async (path: string, body: unknown, status: number) => {
    const res = await service.app.request(`http://localhost/api/prompt-presets${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-nobot': '1' },
      body: JSON.stringify(body),
    })
    const text = await res.text()
    assert.equal(res.status, status, text.slice(0, 150))
    if (path.endsWith('/export') && status === 200) assert.equal(res.headers.get('cache-control'), 'no-store')
    else assert.doesNotMatch(text, /payloadMarker/)
    assert.doesNotMatch(text, /private-source|secret-value|private-book/)
    return JSON.parse(text)
  }
  return { db, store, post }
}

test('Export keeps all scan controls, all layouts and the same prompt after importing again', (t) => {
  const { store } = setup(t)
  const first = importPreset(source, undefined, '23')
  const file = exportCompletion(first.preset)
  assert.deepEqual(file.world_info_settings, scan)
  assert.deepEqual(file.prompt_order.find((p) => p.character_id === 100001)?.order, source.prompt_order[1]!.order)
  assert.deepEqual(file.prompt_order.find((p) => p.character_id === 23)?.order, source.prompt_order[0]!.order)
  assert.doesNotMatch(JSON.stringify(file), /private-source|secret-value|private-book|payloadMarker/)
  const restored = importPreset(JSON.parse(JSON.stringify(file)))
  assert.equal(restored.orderId, '23')
  assert.deepEqual(exportCompletion(restored.preset).prompt_order, file.prompt_order)
  assert.deepEqual(importPreset(file, undefined, '100001').preset.order, importPreset(source).preset.order)
  assert.deepEqual(loreSettings.parse(restored.preset), loreSettings.parse(first.preset))
  const preview = (input: typeof first.preset) => {
    const p = store.prompts.create(input)
    const chat = store.start(1, { actors: [], muted: [] }, { promptPreset: p.id }, null, [
      { role: 'user', text: 'rain', timestamp: 1 },
      { role: 'assistant', text: 'Step', timestamp: 2 },
      { role: 'user', text: 'Three', timestamp: 3 },
      { role: 'assistant', text: 'Four', timestamp: 4 },
    ])
    store.lore.add(1, [{ keys: ['rain'], content: 'Older world fact' }], chat)
    return new ChatSession(store, chat)
      .preview('compatible/test', { type: 'ask', text: 'Now' })
      .messages.map(({ role, content }) => [role, content])
  }
  const expected = preview(first.preset)
  assert.match(JSON.stringify(expected), /Older world fact/)
  assert.deepEqual(preview(restored.preset), expected)
})

test('Preset packages preserve scripts only on explicit export, copy cold orders and never revive deleted blocks', async (t) => {
  const { db, store, post } = setup(t)
  const saved: PresetRecord = await post('/import', { source, orderId: '23' }, 201)
  const { id, revision, preset } = saved
  assert.equal(saved.scripts, 1)
  assert.doesNotMatch(JSON.stringify(store.prompts.forPrompt(id)), /orderProfiles|payloadMarker/)
  const adjusted = {
    ...preset,
    keepPrompt: true,
    temporaryVariables: true,
    order: preset.order.map((s) => (s.identifier === 'note' ? { ...s, enabled: false } : s)),
  }
  const file = await post(`/${id}/export`, { format: 'native', revision, draft: adjusted, includeScripts: true }, 200)
  assert.equal(file.spec, presetArchive)
  assert.equal(file.scripts[0].content, 'window.payloadMarker=1')
  const restored: PresetRecord = await post('/import', { source: file }, 201)
  assert.deepEqual(restored.preset, adjusted)
  assert.deepEqual(store.prompts.scripts(restored.id), store.prompts.scripts(id))
  assert.equal(store.prompts.get(id).preset.keepPrompt, false)
  const safe = await post(`/${id}/export`, { format: 'completion', revision }, 200)
  assert.equal(safe.extensions.tavern_helper, undefined)
  assert.deepEqual(safe.prompt_order[0].order, source.prompt_order[1]!.order)
  const copy: PresetRecord = await post(
    '',
    { ...restored.preset, copyFrom: { id: restored.id, revision: restored.revision } },
    201,
  )
  const portable = await post(`/${copy.id}/export`, { format: 'completion', revision: 1, includeScripts: true }, 200)
  assert.deepEqual(portable.prompt_order[1].order, source.prompt_order[0]!.order)
  assert.equal(portable.prompt_order[0].order[1].enabled, false)
  assert.deepEqual(preparePresetImport(portable, undefined, '23').scripts, store.prompts.scripts(id))
  const changed = store.prompts.update(copy.id, copy.revision, {
    ...copy.preset,
    prompts: preset.prompts.filter((p) => p.identifier !== 'main'),
    order: preset.order.filter((p) => p.identifier !== 'main'),
  })
  const result = await post(`/${copy.id}/export`, { revision: changed.revision, format: 'completion' }, 200)
  assert.deepEqual(result.prompt_order[1].order, order('chatHistory'))
  await post(`/${copy.id}/export`, { format: 'native', revision: copy.revision, includeScripts: true }, 409)
  const count = store.prompts.list().length
  for (const invalid of [
    { ...file, version: 99 },
    { ...file, orderProfiles: { groups: [], active: 2 } },
    { ...file, copyFrom: { id, revision } },
    { ...file, scripts: Array(33).fill(file.scripts[0]) },
  ]) {
    await post('/import', { source: invalid }, 400)
  }
  assert.equal(store.prompts.list().length, count)
  store.prompts.remove(id, revision)
  assert.equal(db.prepare('SELECT 1 FROM preset_orders WHERE preset_id=?').get(id), undefined)
  assert.equal(store.prompts.scripts(copy.id).length, 1)
})

test('Inactive orders cannot reactivate a prompt whose only trigger is unsupported', () => {
  const incoming = importPreset({
    ...source,
    prompts: [
      ...source.prompts,
      { identifier: 'limited', injection_trigger: ['unsupported'], content: 'do not enable' },
    ],
    prompt_order: [source.prompt_order[0], { character_id: 23, order: order('limited', 'chatHistory') }],
  })
  const output = exportCompletion(incoming.preset)
  assert.deepEqual(output.prompt_order[1]?.order, order('chatHistory'))
  assert.ok(incoming.unsupported.includes('unsupported'))
  const selected = importPreset(output, undefined, '23')
  assert(!selected.preset.order.some((s) => s.identifier === 'limited'))
  const native = preparePresetImport({
    spec: presetArchive,
    version: 1,
    preset: importPreset({ ...source, main_prompt: '{{setvar::a::b}}', prompts: [], prompt_order: undefined }).preset,
  })
  assert.equal(native.report.variableMacros, true)
  assert.equal(native.report.regex?.count, 1)
})

test('A layout with no global order exports a usable global ID without losing the source ID', () => {
  for (const character_id of [0, '23', 23, 'profile']) {
    const first = importPreset({ ...source, prompt_order: [{ ...source.prompt_order[1], character_id }] })
    const file = exportCompletion(first.preset)
    assert.deepEqual(file.prompt_order, [{ character_id: 100001, order: source.prompt_order[1]!.order }])
    const again = importPreset(file)
    assert.equal(again.orderId, String(character_id))
    assert.deepEqual(again.preset.order, first.preset.order)
    assert.deepEqual(again.preset.orderProfiles, first.preset.orderProfiles)
  }
})
