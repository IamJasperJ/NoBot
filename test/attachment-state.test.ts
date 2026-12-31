import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { type TestContext, test } from 'node:test'
import { localReply } from '../src/chats/message.ts'
import { type ChatCursor, ChatStore } from '../src/chats/store.ts'
import { ChatSession } from '../src/runtime/session.ts'
import { createWorkspace } from '../src/server/workspace.ts'
import { initializeChatDatabase } from '../src/storage/schema.ts'

function setup(t: TestContext) {
  const db = new DatabaseSync(':memory:')
  const store = new ChatStore(db)
  const service = createWorkspace(store)
  t.after(() => service.close())
  const start = store.start(1, { actors: [], muted: [] })
  const first = store.play.append(start, { kind: 'player', text: 'Start' }).cursor
  const root = store.play.saveSummary(first, 'Prior summary')
  const files = [{ name: 'scene.md', text: 'Attachment fact' }]
  const input = store.play.append(root, { kind: 'player', text: 'Caption', files }).cursor
  const reply = (chat: ChatCursor, name: string) => {
    const next = store.saveRound(
      chat,
      undefined,
      [
        {
          steps: [localReply(name)],
          loreEffects: { turn: 2, entries: [name] },
          variableWrites: [{ name: 'generated', value: name, characterId: null }],
        },
      ],
      1,
    )
    const manual = store.variables.replace(next, null, { generated: name, manual: { name } })
    return store.play.saveSummary(manual, `Accepted ${name}`)
  }
  const hasLore = (chat: ChatCursor) => !!db.prepare('SELECT 1 FROM lore_activations WHERE message_id=?').get(chat.leaf)
  const restore = (version: number) => store.files.restore({ world: 1, version, title: 'Restored' })
  return { db, store, app: service.app, root, input, reply, hasLore, restore }
}

function preview(store: ChatStore, chat: ChatCursor, draft = false) {
  const session = new ChatSession(store, chat)
  const op = draft ? { type: 'summarize' as const } : { type: 'ask' as const, text: 'What next?' }
  return JSON.stringify(session.preview('compatible/test', op).messages)
}

test('Changing a shared attachment invalidates only dependent branches and keeps manual state', (t) => {
  const { db, store, input, root, reply, hasLore } = setup(t)
  const a = reply(input, 'A')
  const b = reply(store.switchTo(a, input.leaf!, false).cursor, 'B')
  const c = reply(store.switchTo(b, root.leaf!, false).cursor, 'C')
  const current = store.switchTo(c, a.leaf!, false).cursor
  assert.match(preview(store, current), /Accepted A/)
  const changed = store.editFile(current, input.leaf!, { action: 'exclude', index: 0 })
  assert.equal(store.timeline.page(changed).find((m) => m.id === input.leaf)?.editedAt, null)
  assert.equal(store.play.summary(changed)?.text, 'Accepted A')
  assert.equal(store.play.summary(changed)?.needsReview, true)
  assert.doesNotMatch(preview(store, changed), /Accepted|Prior summary|Attachment fact/)
  assert.doesNotMatch(preview(store, changed, true), /Accepted|Prior summary|Attachment fact/)
  assert.deepEqual(store.variables.values(changed, null), { manual: { name: 'A' } })
  assert.equal(hasLore(changed), false)
  const reviewed = store.play.saveSummary(changed, 'Revised')
  assert.match(preview(store, reviewed), /Revised/)
  const sibling = store.switchTo(reviewed, b.leaf!, false).cursor
  assert.equal(store.play.summary(sibling)?.needsReview, true)
  assert.deepEqual(store.variables.values(sibling, null), { manual: { name: 'B' } })
  assert.equal(hasLore(sibling), false)
  const unrelated = store.switchTo(sibling, c.leaf!, false).cursor
  assert.match(preview(store, unrelated), /Accepted C/)
  assert.deepEqual(store.variables.values(unrelated, null), { generated: 'C', manual: { name: 'C' } })
  assert.ok(hasLore(unrelated))
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
})

test('Review status follows forks and versions. Reconfirming or clearing is scoped to the selected chat', async (t) => {
  const { store, input, reply, restore, app } = setup(t)
  const current = reply(input, 'Original')
  const removed = store.editFile(current, input.leaf!, { action: 'remove', index: 0 })
  const prior = store.versions(1, removed.id)[0]!.id
  const snapshot = store.saveVersion(removed)
  const fork = await store.files.fork(removed)
  const copy = await restore(snapshot)
  for (const chat of [fork, copy]) {
    assert.equal(store.play.summary(chat)?.needsReview, true)
    assert.doesNotMatch(preview(store, chat), /Accepted Original/)
  }
  const restored = await restore(prior)
  assert.match(preview(store, restored), /Accepted Original/)
  assert.match(preview(store, restored), /Attachment fact/)
  const url = `http://localhost/api/worlds/1/chats/${copy.id}/summary`
  const response = await app.request(url)
  assert.equal(response.status, 200)
  assert.partialDeepStrictEqual(await response.json(), { text: 'Accepted Original', needsReview: true })
  const accepted = await app.request(url, {
    method: 'PUT',
    headers: { 'x-nobot': '1', 'content-type': 'application/json' },
    body: JSON.stringify({ revision: copy.revision, text: 'Accepted Original' }),
  })
  assert.equal(accepted.status, 200)
  assert.equal((await app.request(`${url}?revision=${copy.revision}`)).status, 409)
  assert.match(preview(store, store.cursor(copy.id)), /Accepted Original/)
  assert.equal(store.play.summary(removed)?.needsReview, true)
  const cleared = store.play.saveSummary(removed, null)
  const after = await restore(store.saveVersion(cleared))
  assert.equal(store.play.summary(after), null)
  assert.doesNotMatch(preview(store, after), /Accepted Original|Prior summary/)
})

test('Only changes to visible input invalidate state. Legacy nullable summaries survive database initialization', async (t) => {
  const { db, store, input, reply, restore, hasLore } = setup(t)
  const excluded = store.editFile(input, input.leaf!, { action: 'exclude', index: 0 })
  const active = reply(excluded, 'NoFile')
  const unchanged = store.editFile(active, input.leaf!, { action: 'exclude', index: 0 })
  const copy = await store.files.fork(unchanged)
  const anchor = store.timeline.page(copy).find((m) => m.files?.length)!.id
  const restoredInput = store.editFile(copy, anchor, { action: 'include', index: 0 })
  assert.equal(store.play.summary(restoredInput)?.needsReview, true)
  assert.equal(hasLore(restoredInput), false)
  const removed = store.editFile(unchanged, input.leaf!, { action: 'remove', index: 0 })
  assert.match(preview(store, removed), /Accepted NoFile/)
  assert.ok(hasLore(removed))
  assert.equal(store.variables.values(removed, null).generated, 'NoFile')
  const version = store.saveVersion(store.play.saveSummary(removed, null))
  const old = JSON.parse(String(db.prepare('SELECT state FROM chat_versions WHERE id=?').get(version)!.state))
  old.summaries = old.summaries.map((row: unknown[]) => row.slice(0, 3))
  db.prepare('UPDATE chat_versions SET state=? WHERE id=?').run(JSON.stringify(old), version)
  db.exec('DROP TABLE summary_reviews')
  initializeChatDatabase(db)
  const restored = await restore(version)
  assert.equal(store.play.summary(restored), null)
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
})

test('Legacy invalidation triggers retire before an edit, and only dependent branches need review', (t) => {
  const { db, store, input, root, reply, hasLore } = setup(t)
  const a = reply(input, 'A')
  const b = reply(store.switchTo(a, input.leaf!, false).cursor, 'B')
  const c = reply(store.switchTo(b, root.leaf!, false).cursor, 'C')
  for (const name of ['review_summary', 'reset_lore_effects', 'reset_variable_writes']) {
    db.exec(`CREATE TRIGGER ${name} AFTER UPDATE OF content ON messages
      BEGIN SELECT RAISE(ABORT,'Old trigger still active'); END;`)
  }
  initializeChatDatabase(db)
  const same = store.edit(c, input.leaf!, 'Caption', false).cursor
  assert.ok(hasLore(a) && hasLore(b))
  assert.equal(store.play.summary(a)?.needsReview, undefined)
  const edited = store.edit(same, input.leaf!, 'Edited', false).cursor
  for (const chat of [a, b]) {
    assert.equal(store.play.summary(chat)?.needsReview, true)
    assert.equal(store.variables.values(chat, null).generated, undefined)
    assert.equal(hasLore(chat), false)
  }
  assert.match(preview(store, edited), /Accepted C/)
  assert.ok(hasLore(edited))
  assert.deepEqual(store.variables.values(edited, null), { generated: 'C', manual: { name: 'C' } })
  assert.equal(store.play.summary(root)?.needsReview, undefined)
})

test('Bulk visibility uses the first changed floor and a stale edit rolls back all derived effects', (t) => {
  const { store, input, reply, root, hasLore } = setup(t)
  const hidden = store.play.visibility(input, root.leaf!, true)
  const earlier = store.play.saveSummary(store.switchTo(hidden, root.leaf!, false).cursor, 'Hidden root')
  const current = reply(store.switchTo(earlier, input.leaf!, false).cursor, 'A')
  const selection = { start: 0, end: 2 }
  assert.throws(() => store.play.visibility({ ...current, revision: current.revision - 1 }, selection, true), {
    code: 'STALE_CHAT',
  })
  assert.ok(hasLore(current))
  assert.equal(store.play.summary(current)?.needsReview, undefined)
  assert.equal(store.variables.values(current, null).generated, 'A')
  const changed = store.play.visibility(current, selection, true)
  assert.equal(hasLore(changed), false)
  assert.deepEqual(store.variables.values(changed, null), { manual: { name: 'A' } })
  assert.partialDeepStrictEqual(store.play.summary(changed), { text: 'Accepted A', needsReview: true })
  assert.equal(store.play.summary(earlier)?.needsReview, undefined)
  const accepted = store.play.saveSummary(changed, 'All hidden')
  const same = store.play.visibility(accepted, selection, true)
  assert.equal(store.play.summary(same)?.needsReview, undefined)
  const shown = store.play.visibility(same, selection, false)
  assert.equal(store.play.summary(shown)?.needsReview, true)
})
