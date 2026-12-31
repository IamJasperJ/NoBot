import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { type TestContext, test } from 'node:test'
import { localReply } from '../src/chats/message.ts'
import { type ChatCursor, ChatStore } from '../src/chats/store.ts'
import { playerTurns } from '../src/chats/timeline.ts'
import { createWorkspace } from '../src/server/workspace.ts'

function setup(t: TestContext, dir?: string) {
  const db = new DatabaseSync(dir ? join(dir, 'chat.sqlite') : ':memory:')
  const store = new ChatStore(db)
  const service = createWorkspace(store)
  t.after(async () => {
    await service.close()
    if (dir) rmSync(dir, { recursive: true, force: true })
  })
  const request = (chat: ChatCursor, method: string, target: object) =>
    service.app.request(`http://localhost/api/worlds/${chat.worldId}/chats/${chat.id}/removal`, {
      method,
      headers: { 'Content-Type': 'application/json', 'X-NoBot': '1' },
      body: JSON.stringify({ revision: chat.revision, ...target }),
    })
  const turn = (text: string, chat?: ChatCursor) =>
    store.saveRound(chat, { role: 'user', content: text, timestamp: 1 }, [{ steps: [localReply(`${text}!`)] }], 1)
  const lines = (chat: ChatCursor) => store.timeline.page(chat).map((m) => m.content)
  return { store, db, request, turn, lines, jobs: service.jobs }
}

function branches(t: TestContext) {
  const branch = setup(t)
  const { store, turn } = branch
  const a = turn('A')
  const b = turn('B', a)
  const c = turn('C', b)
  const parent = store.questionFor(c, b.leaf!)
  const alternative = store.saveRound(c, undefined, [{ steps: [localReply('B2!')] }], 1, undefined, parent)
  const d = turn('D', alternative)
  return { ...branch, a, b, c, d, parent, alternative }
}

test('Removal preview counts only the selected subtree, rejects stale or off-path writes, and preserves its parent', async (t) => {
  const { store, db, request, lines, d, c, parent, alternative } = branches(t)
  const subtree = { mode: 'subtree', id: parent }
  assert.deepEqual(await (await request(d, 'POST', subtree)).json(), { revision: d.revision, count: 7, offPath: 3 })
  assert.deepEqual(await (await request(d, 'POST', { mode: 'chat' })).json(), {
    revision: d.revision,
    count: 9,
    offPath: 3,
  })
  for (const bad of [
    { mode: 'messages', ids: [] },
    { mode: 'messages', ids: [d.leaf, d.leaf] },
    { mode: 'messages', ids: [d.leaf, c.leaf] },
    { mode: 'messages', ids: Array.from({ length: 1001 }, (_, i) => i + 1) },
    { mode: 'subtree', id: c.leaf },
    { mode: 'chat', id: d.leaf },
  ]) {
    assert.equal((await request(d, 'DELETE', bad)).status, 400)
    assert.equal((await request(d, 'POST', bad)).status, 400)
  }
  assert.equal((await request({ ...d, worldId: 2 }, 'DELETE', subtree)).status, 400)
  const edited = store.edit(d, d.leaf!, 'New', false).cursor
  assert.equal((await request(d, 'DELETE', subtree)).status, 409)
  const cut = { mode: 'subtree', id: alternative.leaf }
  assert.deepEqual(await (await request(edited, 'POST', cut)).json(), {
    revision: edited.revision,
    count: 3,
    offPath: 0,
  })
  assert.equal((await request(edited, 'DELETE', cut)).status, 200)
  const next = store.cursor(d.id)
  assert.equal(next.leaf, parent)
  assert.deepEqual(lines(next), ['A', 'A!', 'B'])
  assert.deepEqual(lines(store.switchTo(next, c.leaf!, false).cursor), ['A', 'A!', 'B', 'B!', 'C', 'C!'])
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
})

test('Noncontiguous bulk removal reconnects surviving children and preserves unrelated branch state', async (t) => {
  const { db, store, request, lines, c, d, alternative } = branches(t)
  const manual = { name: 'manual', value: 'yes', characterId: null }
  const auto = { ...manual, name: 'auto' }
  store.variables.record(c, [auto])
  store.variables.record(d, [auto])
  let chat = store.variables.update(d, manual)
  chat = store.play.saveSummary(chat, 'Old D')
  chat = store.play.mark(chat, 'removed', alternative.leaf!).cursor
  chat = store.play.mark(chat, 'kept').cursor
  const before = store.switchTo(chat, c.leaf!, false).cursor
  chat = store.switchTo(store.play.saveSummary(before, 'Old C'), d.leaf!, false).cursor
  for (const message of [c, d]) db.prepare("INSERT INTO lore_activations VALUES(?,2,'[]')").run(message.leaf)
  const question = store.questionFor(chat, d.leaf!)
  const selection = { mode: 'messages', ids: [question, alternative.leaf] }
  assert.deepEqual(await (await request(chat, 'POST', selection)).json(), {
    revision: chat.revision,
    count: 2,
    offPath: 0,
  })
  assert.equal((await request(chat, 'DELETE', selection)).status, 200)
  const next = store.cursor(chat.id)
  assert.deepEqual(lines(next), ['A', 'A!', 'B', 'D!'])
  assert.equal(playerTurns(db, next), 2)
  assert.deepEqual(store.variables.read(next).entries, [manual])
  assert.partialDeepStrictEqual(store.play.summary(next), { text: 'Old D', needsReview: true })
  assert.deepEqual(
    store.play.checkpoints(next).map((c) => c.name),
    ['kept'],
  )
  assert.deepEqual(
    db
      .prepare('SELECT message_id FROM lore_activations')
      .all()
      .map((row) => row.message_id),
    [c.leaf],
  )
  assert.deepEqual(
    Array.from(store.timeline.visible(next), (m) => m.text),
    lines(next),
  )
  const sibling = store.switchTo(next, c.leaf!, false).cursor
  assert.deepEqual(lines(sibling), ['A', 'A!', 'B', 'B!', 'C', 'C!'])
  assert.deepEqual(store.variables.read(sibling).entries, [auto])
  assert.equal(store.play.summary(sibling)?.text, 'Old C')
  assert.equal(playerTurns(db, sibling), 3)
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
})

test('Removing shared ancestors preserves every alternative and keeps interleaved chats independent', (t) => {
  const { db, store, turn, lines, d, c, parent } = branches(t)
  const separate = turn('E')
  const tail = turn('F', d)
  const root = store.timeline.page(tail)[0]!.id
  // A streaming export can hold a cursor on another chat while waiting for the next read.
  const stream = store.timeline.visible(separate)
  assert.equal(stream.next().value?.text, 'E')
  assert.throws(() => store.remove(tail, { mode: 'messages', ids: [root, separate.leaf!] }), {
    code: 'MESSAGE_OFF_PATH',
  })
  const next = store.remove(tail, { mode: 'messages', ids: [parent, root, tail.leaf!] })
  assert.deepEqual(lines(next), ['A!', 'B2!', 'D', 'D!', 'F'])
  assert.equal(store.options(next).title, 'D')
  assert.equal(playerTurns(db, next), 2)
  assert.deepEqual(
    Array.from(stream, (m) => m.text),
    ['E!'],
  )
  assert.deepEqual(lines(separate), ['E', 'E!'])
  const selected = store.switchTo(next, c.leaf!, false).cursor
  assert.deepEqual(lines(selected), ['A!', 'B!', 'C', 'C!'])
  assert.equal(playerTurns(db, selected), 1)
  for (const chat of [next, selected, separate])
    assert.deepEqual(
      Array.from(store.timeline.visible(chat), (m) => m.text),
      lines(chat),
    )
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
})

test('Whole-chat deletion clears the selection and location, leaving its world and neighboring chats intact', async (t) => {
  const { db, store, request } = setup(t)
  const { id } = store.worlds.create('Other')
  const first = store.start(id, { actors: [], muted: [] })
  const second = store.start(id, { actors: [], muted: [] })
  const target = { mode: 'chat' } as const
  assert.throws(() => store.removalPreview({ ...second, worldId: 1 }, target), { code: 'STALE_CHAT' })
  assert.deepEqual(await (await request(second, 'POST', target)).json(), {
    revision: second.revision,
    count: 0,
    offPath: 0,
  })
  assert.equal((await request(second, 'DELETE', target)).status, 200)
  assert.equal(store.selectedChatId(id), null)
  assert.equal(db.prepare('SELECT 1 FROM locations WHERE chat_id=?').get(second.id), undefined)
  assert.deepEqual(
    store.timeline.list(id).map((chat) => chat.id),
    [first.id],
  )
  assert.equal((await request(second, 'DELETE', target)).status, 400)
})

test('Deleting the last active path selects a retained alternative or leaves an empty chat', (t) => {
  const { store, turn, lines } = setup(t)
  const original = turn('old')
  const root = store.questionFor(original, original.leaf!)
  const current = store.saveRound(original, undefined, [{ steps: [localReply('new')] }], 1, undefined, root)
  const result = store.remove(current, { mode: 'messages', ids: [current.leaf!, root] })
  assert.equal(result.leaf, original.leaf)
  assert.deepEqual(lines(result), ['old!'])
  assert.equal(store.options(result).title, '新会话')
  const empty = store.remove(result, { mode: 'subtree', id: original.leaf! })
  assert.equal(empty.leaf, null)
  assert.deepEqual(store.branches(empty), [])
  assert.deepEqual(lines(turn('fresh', empty)), ['fresh', 'fresh!'])
})

test('Large removals run in the history worker and temporarily exclude generation on that chat', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'nobot-removal-'))
  const { store, db, jobs } = setup(t, dir)
  let chat = store.start(1, { actors: [], muted: [] })
  store.transaction(() => {
    for (let i = 0; i < 1100; i++) chat = store.play.append(chat, { kind: 'player', text: String(i) }).cursor
  })
  const first = Number(db.prepare('SELECT min(id) AS id FROM messages WHERE chat_id=?').get(chat.id)!.id)
  const events: string[] = []
  store.hooks.api.on('chat.changed', (e) => events.push(e.change))
  const pending = store.files.remove(chat, { mode: 'messages', ids: [first, first + 200] })
  assert.throws(() => jobs.assertIdle(chat), { code: 'HISTORY_WRITE_BUSY' })
  const next = await pending
  jobs.assertIdle(next)
  assert.equal(playerTurns(db, next), 1098)
  assert.equal(db.prepare('SELECT count(*) AS n FROM story_segments WHERE chat_id=?').get(chat.id)?.n, 1)
  assert.deepEqual(store.removalPreview(next, { mode: 'chat' }), { count: 1098, offPath: 0, revision: next.revision })
  await assert.rejects(store.files.remove(chat, { mode: 'chat' }), { code: 'STALE_CHAT' })
  await store.files.remove(next, { mode: 'chat' })
  assert.deepEqual(events, ['messagesRemoved', 'deleted'])
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
})
