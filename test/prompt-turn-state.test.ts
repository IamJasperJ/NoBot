import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { type TestContext, test } from 'node:test'
import { promptPermissions } from '../shared/plugins.ts'
import type { DialogueView } from '../shared/prompt-channel.ts'
import { ChatStore } from '../src/chats/store.ts'
import { ChatSession } from '../src/runtime/session.ts'
import { createWorkspace } from '../src/server/workspace.ts'

const model = 'compatible/test'
const input = 'original player line'
const greeting = 'original assistant line'
const view: DialogueView = {
  user: 'provisional user',
  assistant: `advice + ${greeting}`,
  extra: { marker: 'draft-only', nested: { order: [1, true] } },
}
const other: DialogueView = {
  user: 'alternate user',
  assistant: 'alternate assistant',
  extra: { marker: 'alternative' },
}
type Action = 'ask' | 'swipe' | 'regenerate' | 'continue'

async function fixture(t: TestContext) {
  const db = new DatabaseSync(':memory:')
  const service = createWorkspace(new ChatStore(db))
  t.after(() => service.close())
  const { store, panels, plugins } = service
  const plugin = 'state-test'
  const permissions = [...promptPermissions]
  await plugins.register(
    { id: plugin, name: plugin, apiVersion: 1, version: '1' },
    async () => ({
      activate({ panel }) {
        panel({ title: 'State', html: '<main></main>', permissions, start: 'preset', filters: ['prompt'] })
      },
    }),
    true,
  )
  await plugins.update(plugin, { enabled: true, revision: 0, values: {} })
  const createPreset = () =>
    store.prompts.create(store.prompts.get('tavern').preset, { scripts: [{ name: 'State', content: 'void 0' }] })
  const preset = createPreset()
  const actor = store.characters.create({ name: 'Guide', greeting })
  store.start(1, { actors: [actor.id], muted: [] }, { model, promptPreset: preset.id }, 0)
  const cursor = () => store.cursor(store.selectedChatId(1)!, 1)
  const rows = () => store.timeline.page(cursor())
  const count = () => db.prepare('SELECT count(*) AS n FROM prompt_dialogue').get()!.n
  await store.catalog.saveKey('compatible', { apiKey: 'fixture', baseUrl: 'http://127.0.0.1:1/v1' })
  const sent: string[] = []
  let fail = false
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    sent.push(String(init.body))
    if (fail) return Response.json({ error: { message: 'failed' } }, { status: 400 })
    const event = {
      id: 'test',
      model: 'test',
      choices: [{ index: 0, delta: { role: 'assistant', content: `answer ${sent.length}` }, finish_reason: 'stop' }],
    }
    return new Response(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`, {
      headers: { 'content-type': 'text/event-stream' },
    })
  })

  // Use the same grant, ticket, compiler and commit path as the HTTP endpoints.
  async function turn(action: Action, mode: 'preview' | 'run' | 'fail' = 'preview', dialogue?: DialogueView) {
    const current = cursor()
    const op =
      action === 'ask'
        ? { type: 'ask' as const, text: input }
        : action === 'continue'
          ? { type: 'continue' as const }
          : { type: 'retry' as const, id: current.leaf!, mode: action }
    const { token } = panels.open(current, plugin, 1, permissions, store.prompts.scriptBinding(current)!.id)
    const { id } = panels.openPrompt(current, plugin, token)
    const browser = panels.context(current, op, { isMobile: false, projection: { tokens: [token], channel: id } })!
    const signal = AbortSignal.timeout(15000)
    const poll = (reply?: unknown) => panels.pollPrompt(current, plugin, id, token, current.revision, reply, signal)
    const session = new ChatSession(store, current, null, 'visible', browser)
    fail = mode === 'fail'
    const drive = async () => {
      const context = await poll()
      assert.ok('id' in context && context.value.stage === 'context')
      const prompt = await poll({ id: context.id, value: { stage: 'context' } })
      assert.ok('id' in prompt && prompt.value.stage === 'prompt')
      const messages = prompt.value.messages
      const source = context.value.restored ?? { user: input, assistant: greeting }
      const edits = dialogue
        ? messages.flatMap(({ role, content }, index) => {
            if (role === 'user' && content === source.user) return [{ index, text: dialogue.user }]
            if (role === 'assistant' && content === source.assistant) return [{ index, text: dialogue.assistant }]
            return []
          })
        : []
      if (dialogue) assert.equal(edits.length, 2)
      const done = await poll({ id: prompt.id, value: { stage: 'prompt', edits, dialogue } })
      assert.deepEqual(done, { done: true })
      return { restored: context.value.restored, messages: messages.map((m) => m.content) }
    }
    try {
      const task = mode === 'preview' ? session.previewAsync(model, op, signal) : session.generate(model, op)
      const [result] = await Promise.all([
        drive(),
        mode === 'fail' ? assert.rejects(task, { code: 'MODEL_REQUEST_FAILED' }) : task,
      ])
      return result
    } finally {
      panels.finish(browser)
      panels.revoke(token, 1, current.id, plugin)
    }
  }
  return { db, store, preset, createPreset, turn, rows, count, cursor, sent }
}

test('Prompt dialogue commits only on success and restores the published view on swipe, regenerate and continue', async (t) => {
  const { turn, rows, count, cursor, sent } = await fixture(t)
  const first = cursor()
  await turn('ask', 'preview', other)
  assert.equal(sent.length, 0)
  await turn('ask', 'fail', other)
  assert.equal(count(), 0)
  assert.deepEqual(cursor(), first)
  await turn('ask', 'run', view)
  assert.equal(count(), 1)
  assert.match(sent.at(-1)!, /provisional user/)
  assert.match(sent.at(-1)!, /advice \+ original assistant line/)
  assert.doesNotMatch(sent.at(-1)!, /draft-only/)
  const original = rows()
  assert.deepEqual(
    original.map((m) => m.content),
    [greeting, input, 'answer 2'],
  )
  await turn('swipe', 'preview', other)
  await turn('regenerate', 'fail', other)
  for (const op of ['swipe', 'regenerate', 'continue'] as const) {
    const result = await turn(op)
    assert.deepEqual(result.restored, view)
    assert.ok(result.messages.includes(view.user))
    assert.ok(result.messages.includes(view.assistant))
    assert.equal(result.messages.includes('answer 2'), op === 'continue')
  }
  assert.equal((await turn('ask')).restored, undefined)
  assert.equal(count(), 1)
  assert.deepEqual(rows(), original)
})

test('Committed retries and continuation carry the view forward without copying metadata into the model request', async (t) => {
  const { turn, sent, rows, count } = await fixture(t)
  await turn('ask', 'run', view)
  for (const op of ['swipe', 'regenerate', 'continue'] as const) {
    const { restored } = await turn(op, 'run')
    assert.deepEqual(restored, view)
    const wire = sent.at(-1)!
    assert.match(wire, /provisional user/)
    assert.match(wire, /advice \+ original assistant line/)
    assert.doesNotMatch(wire, /draft-only/)
    assert.deepEqual(
      rows()
        .slice(0, 2)
        .map((m) => m.content),
      [greeting, input],
    )
  }
  assert.equal(count(), 3)
  assert.equal(sent.length, 4)
  assert.deepEqual((await turn('swipe')).restored, view)
})

test('Each alternative restores only its own dialogue and edits to either source invalidate it', async (t) => {
  const { turn, store, rows, count, cursor } = await fixture(t)
  await turn('ask', 'run', view)
  const first = cursor().leaf!
  const { restored } = await turn('swipe', 'run', other)
  assert.deepEqual(restored, view)
  const second = cursor().leaf!
  assert.notEqual(first, second)
  assert.equal(count(), 2)
  assert.deepEqual((await turn('continue')).restored, other)
  store.switchTo(cursor(), first, false)
  assert.deepEqual((await turn('regenerate')).restored, view)
  store.switchTo(cursor(), second, false)
  assert.deepEqual((await turn('swipe')).restored, other)
  const [a, u] = rows()
  store.edit(cursor(), u!.id, 'edited player', false)
  assert.equal(count(), 0)
  const changed = await turn('regenerate')
  assert.equal(changed.restored, undefined)
  assert.ok(changed.messages.includes('edited player'))
  store.edit(cursor(), u!.id, input, false)
  assert.equal((await turn('continue')).restored, undefined)
  assert.equal(rows()[0]!.id, a!.id)
})

test('Editing a source or its reply permanently invalidates the difference even if the text is restored', async (t) => {
  for (const index of [0, 2]) {
    const { turn, store, rows, count, cursor } = await fixture(t)
    await turn('ask', 'run', view)
    const source = rows()[index]!
    store.edit(cursor(), source.id, 'changed', false)
    assert.equal(count(), 0)
    store.edit(cursor(), source.id, source.content, false)
    assert.equal((await turn('swipe')).restored, undefined)
  }
})

test('Splicing either source clears every dependent alternative and preserves unrelated prompt state', async (t) => {
  const { db, turn, store, rows, count, cursor } = await fixture(t)
  await turn('ask', 'run', view)
  const first = cursor().leaf!
  const root = rows()[0]!.id
  store.switchTo(cursor(), root, false)
  await turn('ask', 'run', other)
  await turn('swipe', 'run')
  assert.equal(count(), 3)
  const question = rows()[1]!.id
  store.remove(cursor(), { mode: 'messages', ids: [question] })
  assert.equal(count(), 1)
  assert.equal(rows().length, 2)
  store.switchTo(cursor(), first, false)
  assert.deepEqual((await turn('swipe')).restored, view)
  store.remove(cursor(), { mode: 'messages', ids: [root] })
  assert.equal(count(), 0)
  assert.equal(cursor().leaf, first)
  assert.equal((await turn('swipe')).restored, undefined)
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
})

test('Reparenting an unchanged source retires the old view even when its input hash would still match', async (t) => {
  const { turn, store, rows, count, cursor } = await fixture(t)
  const original = cursor().leaf!
  store.edit(cursor(), original, 'earlier introduction', false)
  const target = store.participants.summary(cursor())[0]!.id
  store.play.append(cursor(), { kind: 'character', target, text: greeting })
  await turn('ask', 'run', view)
  const before = rows()
    .slice(-3)
    .map((m) => [m.id, m.content])
  assert.deepEqual((await turn('continue')).restored, view)
  store.remove(cursor(), { mode: 'messages', ids: [original] })
  assert.deepEqual(
    rows().map((m) => [m.id, m.content]),
    before,
  )
  assert.equal(count(), 0)
  assert.equal((await turn('continue')).restored, undefined)
})

test('Dialogue cannot follow another preset or a new preset revision', async (t) => {
  const { turn, store, createPreset, preset, cursor } = await fixture(t)
  await turn('ask', 'run', view)
  store.configure(cursor(), { promptPreset: createPreset().id })
  const switched = await turn('swipe')
  assert.equal(switched.restored, undefined)
  assert.ok(switched.messages.includes(input))
  assert.ok(switched.messages.includes(greeting))
  store.configure(cursor(), { promptPreset: preset.id })
  assert.deepEqual((await turn('swipe')).restored, view)
  store.prompts.update(preset.id, preset.revision, { ...preset.preset, name: 'Revised' })
  assert.equal((await turn('continue')).restored, undefined)
})

test('Composite views follow individual swipes and cannot cross a new approval, preset or chat', async (t) => {
  const { db, store, cursor, turn, rows, createPreset } = await fixture(t)
  const actor = store.participants.summary(cursor())[0]!.characterId
  const script = { id: 'same', type: 'script', enabled: true, name: 'State', content: 'void 0' }
  store.characters.update(actor, { extensions: { tavern_helper: { scripts: [script] } } })
  const sources = store.prompts.sources
  const approve = () => {
    const { kind, id, fingerprint } = sources.list(cursor()).find((source) => source.kind === 'character')!
    sources.select(cursor(), { kind, id, fingerprint, revision: cursor().revision, trusted: true, enabled: ['same'] })
  }
  const count = () => db.prepare('SELECT count(*) AS n FROM script_dialogue').get()!.n
  approve()
  store.configure(cursor(), { promptPreset: 'tavern' })
  await turn('ask', 'run', view)
  const first = cursor().leaf!
  assert.deepEqual((await turn('swipe', 'run', other)).restored, view)
  assert.deepEqual((await turn('continue')).restored, other)
  store.switchTo(cursor(), first, false)
  assert.deepEqual((await turn('regenerate')).restored, view)
  assert.equal(count(), 2)
  store.configure(cursor(), { promptPreset: createPreset().id })
  assert.equal((await turn('continue')).restored, undefined)
  await turn('swipe', 'run', other)
  assert.deepEqual((await turn('continue')).restored, other)
  approve()
  assert.equal((await turn('continue')).restored, undefined)
  await turn('swipe', 'run', view)
  const origin = cursor()
  await store.files.fork(origin)
  assert.equal(sources.list(cursor()).find((s) => s.kind === 'character')?.trusted, false)
  approve()
  assert.equal((await turn('continue')).restored, undefined)
  store.open(origin.id)
  assert.deepEqual((await turn('swipe')).restored, view)
  store.edit(cursor(), rows()[1]!.id, 'edited', false)
  assert.equal(count(), 0)
})

test('Forks preserve the selected prompt view for retries and continuation through a new panel grant', async (t) => {
  const { store, turn, count, cursor, sent, rows } = await fixture(t)
  await turn('ask', 'run', view)
  await turn('swipe', 'run', other)
  const source = cursor()
  const before = await turn('continue')
  const retry = await turn('regenerate')
  const branch = await store.files.fork(source)
  assert.equal(count(), 3)
  assert.equal(cursor().id, branch.id)
  assert.deepEqual(await turn('continue'), before)
  assert.deepEqual(await turn('regenerate'), retry)
  assert.deepEqual((await turn('swipe')).restored, other)
  assert.deepEqual(
    rows().map((m) => m.content),
    [greeting, input, 'answer 2'],
  )

  store.remove(source)
  assert.equal(count(), 1)
  await turn('continue', 'run')
  assert.match(sent.at(-1)!, /alternate user/)
  assert.match(sent.at(-1)!, /alternate assistant/)
  assert.doesNotMatch(sent.at(-1)!, /provisional user|alternative|draft-only/)
  store.edit(cursor(), rows()[1]!.id, 'changed', false)
  assert.equal(count(), 0)
})

test('Script state follows the public branch across comments and hidden dialogue, including a fork', async (t) => {
  const { turn, store, cursor, count, sent, rows } = await fixture(t)
  store.play.append(cursor(), { kind: 'comment', text: 'private note' })
  const skipped = store.play.append(cursor(), { kind: 'player', text: 'excluded text' }).cursor
  store.play.visibility(skipped, skipped.leaf!, true)
  await turn('ask', 'run', view)
  assert.equal(count(), 1)
  assert.doesNotMatch(sent.at(-1)!, /private note|excluded text/)
  assert.deepEqual((await turn('continue')).restored, view)
  await store.files.fork(cursor())
  assert.deepEqual((await turn('regenerate')).restored, view)
  assert.equal(count(), 2)
  const hidden = rows().find((r) => r.content === 'excluded text')!
  store.play.visibility(cursor(), hidden.id, false)
  assert.equal((await turn('continue')).restored, undefined)
  await store.files.fork(cursor())
  assert.equal(count(), 2)
  assert.equal((await turn('continue')).restored, undefined)
})

test('Versions preserve each swipe across edits and deletion without duplicating the live dialogue', async (t) => {
  const { store, db, turn, cursor, rows, sent } = await fixture(t)
  store.play.append(cursor(), { kind: 'comment', text: 'private note' })
  await turn('ask', 'run', view)
  await turn('swipe', 'run', other)
  const source = cursor()
  const saved = store.saveVersion(source)
  const archiveCount = () => db.prepare('SELECT count(*) n FROM version_dialogue').get()!.n
  assert.equal(archiveCount(), 0)
  const restore = async (version: number) => store.files.restore({ version, world: 1, title: 'Revisit' })
  const verifyBoth = async () => {
    assert.deepEqual((await turn('continue')).restored, other)
    const copy = cursor()
    const sibling = store.alternatives(copy, copy.leaf!)[0]!
    store.switchTo(copy, sibling.id, false)
    assert.deepEqual((await turn('regenerate')).restored, view)
  }
  await restore(saved)
  await verifyBoth()
  const user = store.timeline.page(source).find((row) => row.role === 'user')!
  const edited = store.edit(source, user.id, 'replacement', false).cursor
  assert.equal(archiveCount(), 2)
  const without = store.saveVersion(edited)
  store.remove(edited)
  await restore(without)
  assert.equal((await turn('continue')).restored, undefined)
  await restore(saved)
  await verifyBoth()
  await turn('continue', 'run')
  assert.match(sent.at(-1)!, /provisional user/)
  assert.doesNotMatch(sent.at(-1)!, /private note|alternate user|draft-only/)
  assert.ok(rows().some((row) => row.content === input))
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
})

test('Version history recovers deleted prompt dialogue only for the original preset revision', async (t) => {
  const { store, db, turn, cursor, preset } = await fixture(t)
  await turn('ask', 'run', view)
  const source = cursor()
  store.remove(source)
  const version = store.versions(1, source.id)[0]!.id
  const restore = () => store.files.restore({ version, world: 1, title: 'Recovered' })
  await restore()
  assert.deepEqual((await turn('continue')).restored, view)
  store.prompts.update(preset.id, preset.revision, { ...preset.preset, name: 'New revision' })
  await restore()
  assert.equal((await turn('continue')).restored, undefined)
  store.forgetVersions(1, source.id, version)
  assert.equal(db.prepare('SELECT count(*) n FROM version_dialogue').get()!.n, 0)
})

test('Copies never reuse an invalid stamp or a dialogue separated by a newly visible message', async (t) => {
  const { store, db, turn, cursor } = await fixture(t)
  const hidden = store.play.append(cursor(), { kind: 'player', text: 'excluded' }).cursor
  store.play.visibility(hidden, hidden.leaf!, true)
  await turn('ask', 'run', view)
  const chat = cursor()
  const capture = (id: number) => store.files.restore({ world: 1, version: id, title: 'Copy' })
  const valid = store.saveVersion(chat)
  const visible = store.play.visibility(chat, hidden.leaf!, false)
  await capture(store.saveVersion(visible))
  assert.equal((await turn('continue')).restored, undefined)
  await capture(valid)
  assert.deepEqual((await turn('continue')).restored, view)
  const copy = cursor()
  db.prepare("UPDATE prompt_dialogue SET stamp='invalid' WHERE reply=?").run(copy.leaf)
  await capture(store.saveVersion(copy))
  assert.equal((await turn('continue')).restored, undefined)
})
