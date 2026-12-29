import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { exportCompletion, promptBlockLimit } from '../shared/prompt-exchange.ts'
import { ChatStore } from '../src/chats/store.ts'
import { importPreset } from '../src/prompt/import.ts'
import { ChatSession } from '../src/runtime/session.ts'
import { createWorkspace } from '../src/server/workspace.ts'

const rule = {
  id: 'primary',
  placement: [1, 2],
  findRegex: '/raw-(?<num>\\d+)/g',
  replaceString: '<div>visible-$<num></div>',
  markdownOnly: true,
}
const extensions = {
  regex_scripts: [
    rule,
    { ...rule, id: 'prompt', markdownOnly: false, promptOnly: true, replaceString: 'model-$1' },
    { ...rule, id: 'interactive', replaceString: '<span onclick="go()">open</span>' },
  ],
  SPreset: { RegexBinding: { regexes: [{ ...rule, disabled: true }] } },
  tavern_helper: { scripts: [{ content: 'never-import-this-program' }] },
}

test('Draft estimates resolve only their own preset rules and never overwrite live state', async (t) => {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  const workspace = createWorkspace(store)
  t.after(() => workspace.close())
  const profile = (value: string) =>
    importPreset({
      main_prompt: 'Main',
      extensions: {
        regex_scripts: [
          {
            placement: [1],
            findRegex: 'source',
            replaceString: value,
            promptOnly: true,
          },
        ],
      },
    }).preset
  const a = store.prompts.create(profile('first'))
  const b = store.prompts.create(profile('second'))
  const copy = store.prompts.create(a.preset)
  const actor = store.characters.create({ name: 'Guide' })
  let chat = store.start(1, { actors: [actor.id], muted: [] }, { model: 'compatible/demo', promptPreset: a.id })
  const op = { type: 'ask', text: 'source' } as const
  const preview = async (preset?: unknown, status = 200, browser?: unknown) => {
    const response = await workspace.app.request(`http://localhost/api/worlds/1/chats/${chat.id}/prompt-preview`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-NoBot': '1' },
      body: JSON.stringify({ revision: chat.revision, operation: op, preset, browser }),
    })
    assert.equal(response.status, status)
    const result = (await response.json()) as { messages?: { content: string }[] }
    return result.messages?.at(-1)?.content
  }
  const source = { id: a.id, revision: a.revision }
  assert.match((await preview())!, /first/)
  assert.match((await preview(b.preset))!, /second/)
  assert.match((await preview({ ...b.preset, regex: undefined }))!, /source/)
  assert.match((await preview())!, /first/)
  const state = store.regex.list(chat)
  const selected = store.regex.selectPreset(chat, state.revision, a.id, state.preset!.fingerprint, [])
  assert.match((await preview({ ...a.preset, name: 'Renamed' }))!, /source/)
  assert.match((await preview({ ...b.preset, source }))!, /source/)
  assert.match((await preview(b.preset))!, /second/)
  assert.match((await preview({ ...copy.preset, source: { id: copy.id, revision: copy.revision } }))!, /first/)
  await preview({ ...b.preset, source: { ...source, revision: 999 } }, 409)
  await preview(b.preset, 400, { isMobile: true, injections: [] })
  assert.equal(store.regex.list(chat).revision, selected.revision)
  assert.deepEqual(store.cursor(chat.id), chat)
  assert.equal(store.options(chat).promptPreset, a.id)
  chat = store.configure(chat, { promptPreset: b.id })
  const bRules = store.regex.list(chat)
  const bOff = store.regex.selectPreset(chat, bRules.revision, b.id, bRules.preset!.fingerprint, [])
  chat = store.configure(chat, { promptPreset: a.id })
  assert.match((await preview({ ...b.preset, source: { id: b.id, revision: b.revision } }))!, /source/)
  assert.match((await preview(b.preset))!, /second/)
  store.regex.setPaused(chat, bOff.revision, true)
  assert.match((await preview(b.preset))!, /source/)
})

test('Static estimates ignore live panel effects and preserve the full preview path', async (t) => {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  t.after(() => store.close())
  const actor = store.characters.create({ name: 'Guide' })
  const chat = store.start(1, { actors: [actor.id], muted: [] })
  const draft = importPreset({ main_prompt: 'Mobile={{isMobile}}' }).preset
  const ask = { type: 'ask' as const, text: 'raw' }
  let invoked = 0
  const session = new ChatSession(store, chat, null, 'visible', {
    isMobile: true,
    input: 'projected',
    injections: [
      { id: 'sample', position: 'in_chat', role: 'system', depth: 0, content: 'injected', should_scan: false },
    ],
    promptFilter: async (stage) => {
      invoked++
      return stage.stage === 'context' ? { stage: 'context' } : { stage: 'prompt', edits: [] }
    },
  })
  const view = await session.previewAsync('compatible/demo', ask, undefined, draft)
  assert.equal(invoked, 0)
  assert.match(JSON.stringify(view.messages), /Mobile=true/)
  assert.doesNotMatch(JSON.stringify(view.messages), /projected|injected/)
  assert.match(view.messages.at(-1)!.content, /raw/)
  const active = await session.previewAsync('compatible/demo', ask)
  assert.ok(invoked > 0)
  assert.match(JSON.stringify(active.messages), /injected/)
  assert.equal(active.messages.findLast((m) => m.role === 'user')?.content, 'projected')
})

test('Large prompt orders retain native preset rules once and report incompatible extensions', () => {
  const prompts = Array.from({ length: 236 }, (_, i) => ({
    identifier: i === 0 ? 'chatHistory' : `p${i}`,
    content: 'text',
  }))
  const order = prompts.slice(0, 201).map(({ identifier }) => ({ identifier, enabled: true }))
  const result = importPreset({ prompts, prompt_order: [{ character_id: 100001, order }], extensions })
  assert.deepEqual(
    result.preset.order.filter((p) => /^p\d+$|^chatHistory$/.test(p.identifier)),
    order,
  )
  assert.equal(result.preset.prompts.filter((p) => /^p\d+$/.test(p.identifier)).length, 235)
  assert.equal(result.scriptsBlocked, 1)
  assert.deepEqual(result.regex, {
    source: 'regex_scripts',
    count: 3,
    available: 2,
    defaults: 2,
    richText: 1,
    interactive: 1,
    conflicts: [0],
    truncated: 0,
  })
  const exported = exportCompletion(result.preset)
  assert.doesNotMatch(JSON.stringify([result.preset, exported]), /never-import-this-program/)
  assert.deepEqual(importPreset(exported).preset.regex?.scripts, extensions.regex_scripts)
  assert.throws(() =>
    importPreset({ prompts: Array.from({ length: promptBlockLimit + 1 }, (_, i) => ({ identifier: `prompt${i}` })) }),
  )
})

test('An explicit empty list takes priority over bindings, and long rules have bounded support', () => {
  const imported = (ext: unknown) => importPreset({ main_prompt: 'Main', extensions: ext })
  assert.equal(imported({ ...extensions, regex_scripts: [] }).preset.regex, undefined)
  const bound = imported({ SPreset: extensions.SPreset })
  assert.partialDeepStrictEqual(bound.regex, { source: 'SPreset', count: 1, defaults: 0, available: 1 })
  const long = (size: number) => ({ ...rule, findRegex: 'x'.repeat(size) })
  assert.partialDeepStrictEqual(imported({ regex_scripts: [long(1126), long(4097)] }).regex, { count: 2, available: 1 })
})

test('Preset defaults apply automatically and chat overrides respect changes to script content', async (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const store = new ChatStore(db)
  const actor = store.characters.create({ name: 'Ada', greeting: 'raw-1' })
  const { preset } = importPreset({ main_prompt: 'Main', extensions })
  const saved = store.prompts.create(preset)
  const start = () => store.start(1, { actors: [actor.id], muted: [] }, { promptPreset: saved.id })
  let chat = start()
  const other = start()
  const display = (cursor = chat) => store.timeline.page(cursor)[0]?.displayContent
  const context = () =>
    JSON.stringify(new ChatSession(store, chat).preview('compatible/demo', { type: 'ask', text: 'raw-2' }).messages)
  const { fingerprint } = store.regex.list(chat).preset!
  const select = (indices: number[] | null) =>
    store.regex.selectPreset(chat, store.regex.list(chat).revision, saved.id, fingerprint, indices)
  assert.equal(store.regex.list(chat).preset!.mode, 'default')
  assert.equal(display(), '<div>visible-1</div>')
  assert.match(context(), /model-2/)
  assert.throws(() => select([2]))
  assert.equal(select([]).preset!.mode, 'custom')
  assert.equal(display(), undefined)
  assert.equal(display(other), '<div>visible-1</div>')
  assert.equal(select(null).preset!.mode, 'default')
  const active = select([0, 1])
  assert.equal(display(), '<div>visible-1</div>')
  assert.equal(display(other), '<div>visible-1</div>')
  assert.match(context(), /model-2/)
  assert.doesNotMatch(context(), /visible-1|raw-2/)
  const paused = store.regex.setPaused(chat, active.revision, true)
  assert.equal(display(), undefined)
  assert.match(context(), /raw-2/)
  const fork = await store.files.fork(chat)
  assert.ok(store.regex.list(fork).paused)
  store.regex.setPaused(chat, paused.revision, false)
  assert.equal(display(), '<div>visible-1</div>')
  assert.equal(display(fork), undefined)
  chat = store.configure(chat, { promptPreset: null })
  assert.equal(display(), undefined)
  chat = store.configure(chat, { promptPreset: saved.id })
  const renamed = store.prompts.update(saved.id, saved.revision, { ...preset, name: 'Renamed' })
  assert.equal(display(), '<div>visible-1</div>')
  preset.regex!.scripts[0] = { ...rule, replaceString: 'other-$1' }
  store.prompts.update(saved.id, renamed.revision, preset)
  assert.equal(display(), undefined)
  assert.equal(store.regex.list(chat).preset!.mode, 'stale')
  assert.equal(display(other), 'other-1')
  assert.throws(() => select([0]))
  assert.equal(store.timeline.page(chat)[0]?.content, 'raw-1')
})
