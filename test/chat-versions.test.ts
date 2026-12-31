import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { type TestContext, test } from 'node:test'
import { fauxAssistantMessage as say } from '@earendil-works/pi-ai'
import { type ChatCursor, ChatStore } from '../src/chats/store.ts'
import { versionsPerChat } from '../src/chats/versions.ts'
import { importPreset } from '../src/prompt/import.ts'
import { createWorkspace } from '../src/server/workspace.ts'

function setup(t: TestContext, file = false) {
  const root = file ? mkdtempSync(join(tmpdir(), 'history-')) : undefined
  const db = new DatabaseSync(root ? join(root, 'chat.sqlite') : ':memory:')
  const store = new ChatStore(db)
  const service = createWorkspace(store)
  t.after(async () => {
    await service.close()
    if (root) rmSync(root, { recursive: true, force: true })
  })
  const actor = store.characters.create({ name: 'Guide', greeting: 'Hello', alternateGreetings: ['Hi'] })
  const roster = { actors: [actor.id], muted: [] }
  const first = store.start(1, roster, { title: 'Original', scene: 'Test' })
  const save = (chat: ChatCursor, text: string) =>
    store.saveRound(
      chat,
      { role: 'user', content: text, timestamp: 2 },
      [{ speaker: store.participants.list(chat)[0], steps: [say(`${text}!`)] }],
      1,
    )
  const restore = (version: number, world = 1) => store.files.restore({ world, version, title: 'Recovered' })
  const lines = (chat: ChatCursor) => store.timeline.page(chat).map((m) => m.content)
  return { store, db, actor, roster, first, save, restore, lines, api: service.app }
}
test('A version retains the full tree, current branch and its own shared state after edits, splice and deletion', async (t) => {
  const { db, store, actor, first, save, restore, lines } = setup(t)
  const a = save(first, 'A')
  const b = save(a, 'B')
  const parent = store.questionFor(b, a.leaf!)
  const sibling = store.saveRound(
    b,
    undefined,
    [{ speaker: store.participants.list(b)[0], steps: [say('A2')] }],
    1,
    undefined,
    parent,
  )
  const summary = store.play.saveSummary(sibling, 'only A2')
  const mark = store.play.mark(summary, 'checkpoint').cursor
  const start = store.variables.update(mark, { name: 'hp', characterId: actor.id, value: '12' })
  const docs = store.variables.documents
  docs.update(start, 'message', docs.read(start, 'message').token, { name: 'flag', value: { on: true } })
  const manual = store.saveVersion(start)
  assert.equal(db.prepare('SELECT count(*) n FROM version_messages').get()!.n, 0)
  const changed = store.edit(start, start.leaf!, 'Edited').cursor
  const removed = store.remove(changed, { mode: 'messages', ids: [parent] })
  const after = save(removed, 'later')
  const before = store.versions(1, first.id)
  assert.deepEqual(
    before.map((v) => v.reason),
    ['messages', 'edit', 'manual'],
  )
  assert.deepEqual(
    store.previewVersion(1, manual).messages.map((m) => m.text),
    ['Hello', 'A', 'A2'],
  )
  const copy = await restore(manual)
  assert.deepEqual(lines(copy), ['Hello', 'A', 'A2'])
  assert.equal(store.options(copy).scene, 'Test')
  assert.equal(store.play.summary(copy)?.text, 'only A2')
  assert.equal(store.play.checkpoints(copy)[0]?.messageId, copy.leaf)
  assert.equal(store.greetingOptions(copy, store.timeline.page(copy)[0]!.id)!.current, 0)
  assert.deepEqual(docs.read(copy, 'message').values.flag, { on: true })
  assert.equal(store.variables.read(copy).entries[0]?.value, '12')
  const alternative = store.alternatives(copy, copy.leaf!)[0]!
  assert.equal(alternative.preview, 'A!')
  assert.equal(alternative.hasContinuation, true)
  assert.deepEqual(store.cursor(first.id, 1), after)
  assert.deepEqual(lines(after), ['Hello', 'Edited', 'later', 'later!'])
  store.remove(after)
  const latest = store.versions(1, first.id)[0]!
  assert.equal(latest.deleted, true)
  assert.deepEqual(lines(await restore(latest.id)), ['Hello', 'Edited', 'later', 'later!'])
  assert.deepEqual(lines(await restore(manual)), ['Hello', 'A', 'A2'])
  assert.deepEqual(lines(await restore(before[0]!.id)), ['Hello', 'A', 'Edited'])
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
})
test('Versions share frozen messages until a mutation, reject stale writes and prune only an old prefix', async (t) => {
  const { store, db, first, restore, lines } = setup(t)
  let next = first
  for (let i = 0; i < versionsPerChat + 4; i++) next = store.edit(next, first.leaf!, String(i), false).cursor
  const history = store.versions(1)
  assert.equal(history.length, versionsPerChat)
  assert.equal(db.prepare('SELECT count(*) n FROM version_messages').get()!.n, versionsPerChat)
  assert.throws(() => store.edit(first, first.leaf!, 'stale'), { code: 'STALE_CHAT' })
  assert.deepEqual(store.versions(1), history)
  const older = history.at(-1)!
  assert.deepEqual(lines(await restore(older.id)), ['3'])
  store.forgetVersions(1, first.id, history[1]!.id)
  await assert.rejects(restore(older.id), { code: 'CHAT_VERSION_NOT_FOUND' })
  assert.deepEqual(lines(await restore(history[0]!.id)), [String(versionsPerChat + 2)])
  assert.equal(db.prepare('SELECT count(*) n FROM version_messages').get()!.n, 1)
  assert.deepEqual(lines(next), [String(versionsPerChat + 3)])
})
test('Restoring a deleted chat from a file worker remains isolated, preserves bylines and never replays a reply', async (t) => {
  const { db, store, first, save, restore, lines, api } = setup(t, true)
  const world = store.worlds.create('Other')
  const chat = save(first, 'old')
  const call = (path: string, method = 'GET', body?: unknown) =>
    api.request(`http://localhost/api/worlds/${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', 'X-NoBot': '1' },
      body: JSON.stringify(body),
    })
  const version = store.saveVersion(chat)
  await store.files.remove(chat, { mode: 'chat' })
  assert.equal((await call(`${world.id}/chat-versions/${version}`)).status, 400)
  await assert.rejects(restore(version, world.id), { code: 'CHAT_VERSION_NOT_FOUND' })
  assert.deepEqual(store.versions(world.id), [])
  const res = await call(`1/chat-versions/${version}/restore`, 'POST', { title: 'New' })
  assert.equal(res.status, 201)
  const copy = (await res.json()) as ChatCursor
  assert.equal(copy.id, store.selectedChatId(1))
  assert.equal(store.timeline.page(copy).at(-1)?.speakerName, 'Guide')
  assert.deepEqual(lines(copy), ['Hello', 'old', 'old!'])
  assert.equal(store.transcript(copy).length, 3)
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
})
test('Archived messages preserve hidden flags, source text, and in-place continuations without saving tool grants', async (t) => {
  const { store, first, lines, restore } = setup(t)
  const source = store.play.append(first, { kind: 'player', text: 'Hello {{char}}' }).cursor
  const initial = store.saveVersion(source)
  const edited = store.edit(source, source.leaf!, 'Override').cursor
  const hidden = store.play.visibility(edited, edited.leaf!, true)
  const branch = store.saveRound(
    hidden,
    undefined,
    [{ speaker: store.participants.list(first)[0], steps: [say('answer')] }],
    1,
  )
  const saved = store.saveVersion(branch)
  const extended = store.play.extend(branch, { speaker: store.participants.list(branch)[0], steps: [say('more')] })
  assert.deepEqual(lines(await restore(initial)), ['Hello', 'Hello {{char}}'])
  const restored = await restore(saved)
  assert.deepEqual(lines(restored), ['Hello', 'Override', 'answer'])
  assert.equal(store.timeline.page(restored)[1]?.excluded, true)
  assert.equal(store.transcript(restored).length, 2)
  assert.equal(store.variables.read(restored).tools, false)
  assert.notEqual(lines(extended).at(-1), 'answer')
})

test('A restored copy uses the selected preset, explicit regex overrides and remapped story timers', async (t) => {
  const { db, store, actor, first, restore } = setup(t)
  const { preset } = importPreset({
    main_prompt: 'Active',
    extensions: { regex_scripts: [{ placement: [2], findRegex: 'Hello', replaceString: 'Changed' }] },
  })
  const saved = store.prompts.create(preset)
  store.prompts.setWorldPreset(1, saved.id, store.worlds.get(1).updatedAt)
  const explicit = store.configure(first, { promptPreset: 'tavern' })
  const builtin = await restore(store.saveVersion(explicit))
  assert.equal(store.options(builtin).promptPreset, 'tavern')
  const linked = store.configure(explicit, { promptPreset: saved.id })
  const rules = store.regex.list(linked)
  store.regex.selectPreset(linked, rules.revision, saved.id, rules.preset!.fingerprint, [])
  store.lore.add(1, [{ keys: ['go'], content: 'keep', sticky: 3 }], linked)
  const original = store.lore.list(1, linked)[0]!
  store.prompts.record(linked.leaf!, { turn: 1, entries: [`lore/${actor.id}/${original.id}/${original.updatedAt}`] })
  const copy = await restore(store.saveVersion(linked))
  const entry = store.lore.list(1, copy)[0]!
  assert.notEqual(entry.id, original.id)
  assert.ok(store.prompts.timing(copy, 3).starts.has(`lore/${actor.id}/${entry.id}/${entry.updatedAt}`))
  assert.equal(store.options(copy).promptPreset, saved.id)
  assert.equal(store.regex.list(copy).preset?.mode, 'custom')
  assert.equal(store.timeline.page(copy)[0]!.displayContent, undefined)
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
})
test('Atomic multi-message edits create one version and a rollback creates none', async (t) => {
  const { store, first, save, restore, lines } = setup(t)
  const story = save(first, 'first')
  const update = () =>
    store.transaction(() => {
      const edited = store.edit(story, first.leaf!, 'Hi again', false).cursor
      return store.edit(edited, edited.leaf!, 'Updated', false).cursor
    })
  assert.throws(
    () =>
      store.transaction(() => {
        update()
        throw new Error('Stop')
      }),
    /Stop/,
  )
  assert.equal(store.versions(1).length, 0)
  const current = update()
  const versions = store.versions(1, current.id)
  assert.equal(versions.length, 1)
  assert.deepEqual(lines(await restore(versions[0]!.id)), ['Hello', 'first', 'first!'])
  assert.deepEqual(lines(current), ['Hi again', 'first', 'Updated'])
})

test('Snapshot format is explicit and legacy collection strings restore without rewriting the archive', async (t) => {
  const { store, db, first, save, restore, lines } = setup(t)
  const original = store.variables.update(save(first, 'Choice'), { characterId: null, name: 'hp', value: '7' })
  const version = store.saveVersion(original)
  const read = () => String(db.prepare('SELECT state FROM chat_versions WHERE id=?').get(version)!.state)
  const write = (state: unknown) =>
    db.prepare('UPDATE chat_versions SET state=? WHERE id=?').run(JSON.stringify(state), version)
  const data = JSON.parse(read())
  assert.equal(data.format, 1)
  delete data.format
  delete data.prompts
  delete data.injections
  const arrays = [
    'cast',
    'retired',
    'marks',
    'summaries',
    'variables',
    'documents',
    'illustrations',
    'pictures',
    'books',
    'patches',
    'events',
    'lore',
    'presetRegex',
    'cardRegex',
  ]
  for (const key of arrays) {
    assert.ok(Array.isArray(data[key]), key)
    data[key] = JSON.stringify(data[key])
  }
  write(data)
  const saved = read()
  const copy = await restore(version)
  assert.deepEqual(lines(copy), lines(original))
  assert.equal(store.variables.values(copy, null).hp, '7')
  assert.equal(read(), saved)
  const before = db.prepare('SELECT count(*) n FROM chats').get()
  for (const bad of [
    { ...data, format: 1 },
    { ...data, format: 2 },
    { ...data, cast: '[{}]' },
    { ...data, retired: 'null' },
    { ...data, variables: '[' },
  ]) {
    write(bad)
    await assert.rejects(restore(version), { code: 'INVALID_VERSION_STATE' })
    assert.deepEqual(db.prepare('SELECT count(*) n FROM chats').get(), before)
  }
})
