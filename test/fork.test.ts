import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { fauxToolCall, fauxAssistantMessage as say } from '@earendil-works/pi-ai'
import { type ChatCursor, ChatStore } from '../src/chats/store.ts'
import { createWorkspace } from '../src/server/workspace.ts'

test('An independent branch copies a prefix of the active path, never its siblings or later messages', async (t) => {
  const db = new DatabaseSync(':memory:')
  const store = new ChatStore(db)
  t.after(() => store.close())
  const actor = store.characters.create({ name: 'A' })
  const player = store.characters.create({ name: 'P' })
  const roster = { actors: [actor.id], muted: [], player: player.id }
  let chat = store.start(
    1,
    roster,
    { scene: 'Library', mode: 'manual', quickReplies: [{ label: 'Ask', text: 'Next' }] },
    'Hi',
  )
  const initial = chat.leaf!
  const person = store.participants.list(chat).find((p) => p.characterId === actor.id)!
  chat = store.changeParticipant(chat, 1, { type: 'edit', participantId: person.id, patch: { name: 'Ada' } })
  chat = store.play.append(chat, { kind: 'comment', text: 'private' }).cursor
  chat = store.play.append(chat, { kind: 'player', text: 'question' }).cursor
  const question = chat.leaf!
  const other = store.start(1, roster, {}, 'unrelated')
  const old = store.saveRound(chat, undefined, [{ speaker: person, steps: [say('other ending')] }], 1)
  store.lore.add(1, [{ keys: ['question'], content: 'info', sticky: 5 }], old)
  const lore = store.lore.list(1, old)[0]!
  const action = say(fauxToolCall('fixture', {}), { stopReason: 'toolUse' })
  const tool = action.content.find((b) => b.type === 'toolCall')!
  assert.equal(tool.type, 'toolCall')
  const selected = store.saveRound(
    old,
    undefined,
    [
      {
        speaker: person,
        steps: [
          action,
          {
            role: 'toolResult',
            toolCallId: tool.id,
            toolName: 'fixture',
            content: [{ type: 'text', text: 'tool response' }],
            isError: false,
            timestamp: 5,
          },
          say('chosen ending'),
        ],
        loreEffects: { turn: 1, entries: [`lore/${actor.id}/${lore.id}/${lore.updatedAt}`] },
      },
    ],
    1,
    undefined,
    question,
  )
  store.timeline.setStar(selected, selected.leaf!, true)
  chat = store.play.saveSummary(selected, 'summary')
  chat = store.play.mark(chat, 'point').cursor
  chat = store.play.append(chat, { kind: 'player', text: 'later' }).cursor
  const source = store.cursor(chat.id)
  const hookEvents: string[] = []
  store.hooks.on('chat.changed', (e) => hookEvents.push(e.change))
  store.hooks.on('message.saved', (e) => hookEvents.push(e.text))
  await assert.rejects(store.files.fork(old), { code: 'STALE_CHAT' })
  for (const id of [old.leaf, other.leaf, 9999])
    await assert.rejects(store.files.fork(chat, id), { code: 'MESSAGE_OFF_PATH' })
  assert.deepEqual(hookEvents, [])
  const branch = await store.files.fork(chat, selected.leaf, 'Alternate')
  assert.deepEqual(hookEvents, ['forked'])
  assert.notEqual(branch.id, chat.id)
  assert.equal(store.selectedChatId(1), branch.id)
  assert.deepEqual(store.cursor(chat.id), source)
  assert.equal(store.options(branch).title, 'Alternate')
  assert.equal(store.options(branch).scene, 'Library')
  assert.equal(store.options(branch).mode, 'manual')
  assert.deepEqual(store.options(branch).quickReplies, store.options(chat).quickReplies)
  const posts = store.timeline.page(branch)
  assert.deepEqual(
    posts.map((m) => m.content),
    ['Hi', 'private', 'question', 'chosen ending'],
  )
  assert.equal(posts[1]!.excluded, true)
  assert.ok(posts.at(-1)!.starred)
  assert.deepEqual(posts.at(-1)!.info?.tools, ['fixture'])
  assert.equal(posts[0]!.parentId, null)
  assert.notEqual(posts[0]!.id, initial)
  const copied = store.participants.list(branch).find((p) => p.characterId === actor.id)!
  assert.equal(copied.data.name, 'Ada')
  assert.notEqual(person.id, copied.id)
  assert.equal(posts[3]!.speakerId, copied.id)
  assert.equal(store.play.summary(branch)?.messageId, branch.leaf)
  assert.equal(store.play.checkpoints(branch)[0]?.messageId, branch.leaf)
  assert.equal(
    store.transcript(branch).some((m) => m.role === 'toolResult'),
    true,
  )
  assert.equal(store.transcript(branch, branch.leaf, 10, 'visible').length, 3)
  const copyLore = store.lore.list(1, branch)[0]!
  assert.notEqual(copyLore.id, lore.id)
  assert.ok(store.prompts.timing(branch, 5).starts.has(`lore/${actor.id}/${copyLore.id}/${copyLore.updatedAt}`))
  const edited = store.edit(branch, branch.leaf!, 'revised').cursor
  assert.equal(store.timeline.page(chat).at(-2)?.content, 'chosen ending')
  store.remove(chat)
  assert.equal(store.timeline.page(edited).at(-1)?.content, 'revised')
  assert.equal(store.lore.list(1, edited).length, 1)
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
})

test('Reading and forking one alternate leaves the selected reply and its continuation intact', async (t) => {
  const db = new DatabaseSync(':memory:')
  const store = new ChatStore(db)
  const service = createWorkspace(store)
  t.after(() => service.close())
  const roster = { actors: [], muted: [] }
  const other = store.start(1, roster, {}, undefined, [{ role: 'assistant', text: 'Unrelated', timestamp: 1 }])
  const content = `${'A'.repeat(120)}\nBeyond the preview`
  const first = { text: 'Selected', timestamp: 2 }
  const chat = store.start(1, roster, {}, undefined, [
    { role: 'user', text: 'Q', timestamp: 1 },
    {
      role: 'assistant',
      name: 'Ada',
      ...first,
      swipes: { selected: 0, items: [first, { text: content, timestamp: 3 }] },
    },
    { role: 'user', text: 'Next', timestamp: 4 },
    { role: 'assistant', name: 'Ada', text: 'Later', timestamp: 5 },
  ])
  const source = store.timeline.page(chat)
  const anchor = source[1]!.id
  const wrongSpeaker = Number(
    db
      .prepare(`INSERT INTO messages(chat_id,parent_id,role,speaker_name,content,created_at)
      VALUES(?,?,'assistant','Bea','Another speaker',6)`)
      .run(chat.id, source[0]!.id).lastInsertRowid,
  )
  const choices = store.alternatives(chat, anchor)
  assert.deepEqual(
    choices.map((v) => v.preview),
    ['Selected', content.slice(0, 120)],
  )
  assert.equal(choices[0]!.hasContinuation, true)
  const choice = choices[1]!.id
  const path = `http://localhost/api/worlds/1/chats/${chat.id}/messages/`
  const read = (id: number, target: number, revision = chat.revision) =>
    service.app.request(`${path}${id}/alternatives/${target}?revision=${revision}`)
  const result = await read(anchor, choice)
  assert.equal(result.status, 200)
  assert.match(result.headers.get('cache-control')!, /no-store/)
  assert.deepEqual(await result.json(), { content, excluded: false })
  assert.equal((await read(anchor, choice, chat.revision + 1)).status, 409)
  assert.equal((await read(choice, anchor)).status, 400)
  assert.throws(() => store.alternatives(chat, choice), { code: 'INVALID_CHAT_REPLY' })
  await assert.rejects(store.files.fork(chat, choice), { code: 'MESSAGE_OFF_PATH' })
  await assert.rejects(store.files.fork(chat, choice, 'Invalid', anchor), { code: 'INVALID_CHAT_REPLY' })
  for (const invalid of [other.leaf!, chat.leaf!, source[0]!.id, wrongSpeaker]) {
    assert.equal((await read(anchor, invalid)).status, 400)
    await assert.rejects(store.files.fork(chat, anchor, 'Invalid', invalid), { code: 'INVALID_CHAT_REPLY' })
  }
  const branch = await store.files.fork(chat, anchor, 'Alternate', choice)
  assert.deepEqual(
    store.timeline.page(branch).map((line) => line.content),
    ['Q', content],
  )
  assert.deepEqual(store.cursor(chat.id), chat)
  assert.deepEqual(store.timeline.page(chat), source)
  assert.deepEqual(store.alternatives(chat, anchor), choices)
})

test('A failed branch copy rolls back the chat, selection, temporary ID map and events', async (t) => {
  const db = new DatabaseSync(':memory:')
  const store = new ChatStore(db)
  t.after(() => store.close())
  const actor = store.characters.create({ name: 'Ana', greeting: 'hi' })
  const chat = store.start(1, { actors: [actor.id], muted: [] })
  const events: string[] = []
  store.hooks.on('chat.changed', (e) => events.push(e.change))
  db.exec(
    "CREATE TEMP TRIGGER fail_fork BEFORE INSERT ON messages BEGIN SELECT RAISE(ABORT,'Cannot copy a message.'); END;",
  )
  await assert.rejects(store.files.fork(chat), /Cannot copy a message/)
  assert.deepEqual(events, [])
  assert.equal(store.timeline.list(1).length, 1)
  assert.equal(store.selectedChatId(1), chat.id)
  db.exec('DROP TRIGGER fail_fork')
  const branch = await store.files.fork(chat)
  assert.equal(store.selectedChatId(1), branch.id)
  assert.deepEqual(events, ['forked'])
})

test('The fork endpoint checks revisions and keeps custom worlds linear', async (t) => {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  const service = createWorkspace(store)
  t.after(() => service.close())
  const actor = store.characters.create({ name: 'A', greeting: 'hi' })
  const world = store.worlds.create('W')
  store.cast.add(world.id, actor.id)
  const roster = { actors: [actor.id], muted: [] }
  const a = store.start(1, roster)
  const b = store.start(world.id, roster)
  store.activate(world.id, b.id)
  const post = (chat: ChatCursor, revision = chat.revision) =>
    service.app.request(`http://localhost/api/worlds/${chat.worldId}/chats/${chat.id}/fork`, {
      method: 'POST',
      headers: { 'x-nobot': '1', 'content-type': 'application/json' },
      body: JSON.stringify({ revision }),
    })
  assert.equal((await post(a, 0)).status, 409)
  assert.equal((await post(b)).status, 400)
  assert.throws(() => store.alternative(b, b.leaf!, b.leaf!), { code: 'BRANCHING_DISABLED' })
  await assert.rejects(store.files.fork(b, b.leaf, 'Invalid', b.leaf!), { code: 'BRANCHING_DISABLED' })
  const result = await post(a)
  assert.equal(result.status, 201)
  const copied = (await result.json()) as ChatCursor
  assert.equal(copied.worldId, 1)
  assert.equal(store.resume()?.cursor.id, copied.id)
  assert.equal(store.selectedChatId(world.id), b.id)
  assert.equal(store.timeline.page(copied)[0]?.content, 'hi')
  assert.equal(store.timeline.list(world.id).length, 1)
})

test('Only compatible dialogue differences on the copied path are rebound, including world-inherited presets', async (t) => {
  const db = new DatabaseSync(':memory:')
  const store = new ChatStore(db)
  t.after(() => store.close())
  const preset = store.prompts.create(store.prompts.get('tavern').preset, {
    scripts: [{ name: 'test', content: 'void 0' }],
  })
  store.prompts.setWorldPreset(1, preset.id, store.worlds.get(1).updatedAt)
  const state = { plugin: 'test', preset: preset.id, revision: preset.revision }
  const add = (chat: ChatCursor, tag: string) =>
    store.saveRound(
      chat,
      { role: 'user', content: 'request', timestamp: 1 },
      [{ steps: [say('answer')], promptState: { ...state, dialogue: { user: tag, assistant: 'context' } } }],
      1,
    )
  const actor = store.characters.create({ name: 'Guide', greeting: 'intro' })
  const root = store.start(1, { actors: [actor.id], muted: [] })
  const first = add(root, 'first')
  const second = add(first, 'second')
  const last = add(second, 'last')
  const copied = await store.files.fork(last, second.leaf)
  const read = (chat: ChatCursor, actor = state.plugin) =>
    store.restoreDialogue(store.timeline.pluginHistory(chat, 3).messages, { ...state, plugin: actor })
  assert.equal(read(copied)?.dialogue.user, 'second')
  assert.equal(read(copied, 'unrelated'), undefined)
  const earlier = await store.files.fork(copied, store.timeline.page(copied)[2]!.id)
  assert.equal(read(earlier)?.dialogue.user, 'first')
  const count = () => db.prepare('SELECT count(*) AS n FROM prompt_dialogue').get()!.n
  assert.equal(count(), 6)

  // A corrupt stamp must not become valid merely because the copied messages get new IDs.
  db.prepare("UPDATE prompt_dialogue SET stamp='invalid' WHERE reply=?").run(last.leaf)
  const hidden = store.play.visibility(last, first.leaf!, true)
  const invalid = await store.files.fork(hidden)
  assert.equal(count(), 6)
  assert.equal(read(invalid), undefined)
  store.prompts.update(preset.id, preset.revision, { ...preset.preset, name: 'Revised' })
  await store.files.fork(copied)
  assert.equal(count(), 6)
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
})

test('File-backed branches copy in a worker and keep readers available', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'nobot-branch-test-'))
  const db = new DatabaseSync(join(dir, 'db.sqlite'))
  const store = new ChatStore(db)
  t.after(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const chat = store.start(1, { actors: [], muted: [] })
  db.exec(`WITH RECURSIVE numbers(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM numbers WHERE i<3000)
 INSERT INTO messages(id,chat_id,parent_id,role,content,created_at)
 SELECT i,${chat.id},nullif(i-1,0),'user','text'||i,i FROM numbers;
 UPDATE chats SET active_leaf_id=3000 WHERE id=${chat.id}`)
  const source = store.cursor(chat.id, 1)
  const task = store.files.fork(source, 2200)
  await assert.rejects(store.files.fork(source), { code: 'HISTORY_WRITE_BUSY' })
  assert.equal(store.timeline.page(source).length, 60)
  const branch = await task
  await store.files.drain()
  assert.equal(store.timeline.page(branch).at(-1)?.content, 'text2200')
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
  assert.equal(db.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok')
})
