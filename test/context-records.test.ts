import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { type TestContext, test } from 'node:test'
import { localReply } from '../src/chats/message.ts'
import { type ChatCursor, ChatStore } from '../src/chats/store.ts'
import { initializeChatDatabase } from '../src/storage/schema.ts'

function setup(t: TestContext, db = new DatabaseSync(':memory:')) {
  const store = new ChatStore(db)
  t.after(() => store.close())
  const start = () => store.start(1, { actors: [], muted: [] })
  const append = (chat: ChatCursor, text: string) => store.play.append(chat, { kind: 'player', text }).cursor
  const root = append(start(), 'Departure')
  const records = store.contextRecords
  const save = (chat: ChatCursor, data: string) => records.write(chat, 'story', chat.leaf!, data)
  return { store, records, start, append, root, save }
}

test('Plugin records enforce chat revisions and scope by world, chat and owner', (t) => {
  const db = new DatabaseSync(':memory:')
  initializeChatDatabase(db)
  db.exec('DROP TABLE plugin_context_records')
  const { records, root, save, start, append } = setup(t, db)
  assert.equal(records.latest(root, 'story'), null)
  const next = save(root, 'Original')
  assert.equal(next.revision, root.revision + 1)
  assert.throws(() => save(root, 'Stale'), { code: 'STALE_CHAT' })
  assert.equal(records.latest(next, 'story')?.data, 'Original')
  const other = records.write(next, 'another', root.leaf!, { values: ['independent'] })
  const current = save(other, 'Updated')
  assert.equal(records.latest(current, 'story')?.data, 'Updated')
  assert.deepEqual(records.latest(current, 'another')?.data, { values: ['independent'] })
  assert.equal(records.latest({ ...current, worldId: 2 }, 'story'), null)
  const foreign = append(start(), 'Elsewhere')
  assert.equal(records.latest(foreign, 'story'), null)
  assert.throws(() => records.write(foreign, 'story', root.leaf!, 'Wrong chat'), { code: 'MESSAGE_NOT_FOUND' })
})

test('Only the selected path can contribute anchors and uncovered visible messages', (t) => {
  const { store, records, root, save, append } = setup(t)
  const first = save(root, 'Shared')
  const a = save(append(first, 'North'), 'Northern path')
  const b = append(store.switchTo(a, first.leaf!, false).cursor, 'South')
  const hidden = store.play.visibility(b, b.leaf!, true)
  const note = store.play.append(hidden, { kind: 'comment', text: 'Private' }).cursor
  const shown = append(note, 'South again')
  for (const id of [a.leaf!, hidden.leaf!, note.leaf!])
    assert.throws(() => records.write(shown, 'story', id, 'Unavailable'), { code: 'MESSAGE_NOT_FOUND' })
  const prior = { through: root.leaf, data: 'Shared', remaining: 1 }
  assert.deepEqual(records.latest(shown, 'story'), prior)
  const current = save(shown, 'Southern path')
  assert.equal(records.latest(current, 'story')?.remaining, 0)
  assert.deepEqual(records.latest(current, 'story', current.leaf!), prior)
  const cleared = records.write(current, 'story', current.leaf!, null)
  assert.deepEqual(records.latest(cleared, 'story'), prior)
  const previous = store.switchTo(cleared, a.leaf!, false).cursor
  assert.equal(records.latest(previous, 'story')?.data, 'Northern path')
})

test('Editing or hiding an ancestor invalidates only affected records across branches', (t) => {
  const { store, records, root, save, append } = setup(t)
  const first = save(root, 'Shared')
  const shared = append(first, 'Road')
  const a = save(append(shared, 'North'), 'Northern path')
  const b = save(append(store.switchTo(a, shared.leaf!, false).cursor, 'South'), 'Southern path')
  const c = save(append(store.switchTo(b, first.leaf!, false).cursor, 'Return'), 'Unrelated')
  const edited = store.edit(store.switchTo(c, b.leaf!, false).cursor, shared.leaf!, 'River').cursor
  assert.equal(records.latest(edited, 'story')?.data, 'Shared')
  const sibling = store.switchTo(edited, a.leaf!, false).cursor
  assert.deepEqual(records.latest(sibling, 'story'), { through: root.leaf, data: 'Shared', remaining: 2 })
  const unrelated = store.switchTo(sibling, c.leaf!, false).cursor
  assert.equal(records.latest(unrelated, 'story')?.data, 'Unrelated')
  const hidden = store.play.visibility(unrelated, first.leaf!, true)
  assert.equal(records.latest(hidden, 'story'), null)
})

test('Continuations, message splicing and deletion remove stale derived data', (t) => {
  const { store, records, root, save, append } = setup(t)
  const first = save(root, 'Shared')
  const question = append(first, 'What next?')
  const answer = save(store.saveRound(question, undefined, [{ steps: [localReply('Rain')] }], 1), 'Weather')
  const extended = store.play.extend(answer, { steps: [localReply(' and fog')] })
  assert.equal(records.latest(extended, 'story')?.data, 'Shared')
  const revised = save(extended, 'Weather changed')
  const spliced = store.remove(revised, { mode: 'messages', ids: [question.leaf!] })
  assert.deepEqual(records.latest(spliced, 'story'), { through: root.leaf, data: 'Shared', remaining: 1 })
  const removed = store.remove(spliced, { mode: 'messages', ids: [first.leaf!] })
  assert.equal(records.latest(removed, 'story'), null)
})

test('Correcting an earlier record retires its derived versions, but keeps other owners', (t) => {
  const { store, records, root, save, append } = setup(t)
  const first = save(root, 'Initial')
  const next = save(append(first, 'Middle'), 'Derived')
  const last = save(append(next, 'End'), 'Derived again')
  const other = records.write(last, 'another', last.leaf!, 'Independent')
  const corrected = records.write(other, 'story', first.leaf!, 'Revised')
  assert.equal(records.latest(corrected, 'story')?.data, 'Revised')
  assert.equal(records.latest(corrected, 'another')?.data, 'Independent')
  const partial = store.switchTo(corrected, next.leaf!, false).cursor
  assert.equal(records.latest(partial, 'story')?.data, 'Revised')
})
