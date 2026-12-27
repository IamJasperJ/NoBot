import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { ChatStore } from '../src/chats/store.ts'
import { createWorkspace } from '../src/server/workspace.ts'

test('A world search opens a bounded passage on the selected branch and refuses stale or foreign matches', async (t) => {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  const service = createWorkspace(store)
  t.after(() => service.close())
  const chat = await store.files.create(1, {
    roster: { actors: [], muted: [] },
    options: {},
    history: Array.from({ length: 500 }, (_, i) =>
      JSON.stringify({ is_user: !!(i % 2), name: 'T', mes: `sample ${i}` }),
    ).join('\n'),
  })
  const hit = (await store.timeline.searchWorld(1, { q: '218' }))[0]!
  const url = `http://localhost/api/worlds/1/chats/${chat.id}/messages/${hit.messageId}/passage`
  const response = await service.app.request(`${url}?revision=${chat.revision}`)
  assert.equal(response.status, 200)
  const page = (await response.json()) as { id: number; content: string }[]
  assert.equal(page.length, 24)
  assert.ok(page.some((line) => line.id === hit.messageId && line.content === 'sample 218'))
  assert.equal(page.at(-1)?.content, 'sample 229')
  const next = store.switchTo(chat, page[0]!.id, false).cursor
  assert.equal((await service.app.request(`${url}?revision=${chat.revision}`)).status, 409)
  assert.equal((await service.app.request(`${url}?revision=${next.revision}`)).status, 400)
  const hidden = store.play.append(next, { kind: 'comment', text: 'Private' }).cursor
  assert.throws(() => store.timeline.passage(hidden, hidden.leaf!), { code: 'MESSAGE_NOT_FOUND' })
  const other = store.start(1, { actors: [], muted: [] })
  assert.throws(() => store.timeline.passage(other, hit.messageId!), { code: 'MESSAGE_NOT_FOUND' })
})

test('Off-branch checkpoints can be renamed without moving their target or implicitly restoring them', (t) => {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  t.after(() => store.close())
  const chat = store.start(1, { actors: [], muted: [] })
  const root = store.play.append(chat, { kind: 'player', text: 'root' }).cursor
  const prior = store.play.append(root, { kind: 'player', text: 'prior' }).cursor
  const branch = store.play.append(prior, { kind: 'player', text: 'north' }).cursor
  const mark = store.play.mark(branch, 'point')
  const split = store.switchTo(mark.cursor, root.leaf!, false).cursor
  const another = store.play.append(split, { kind: 'player', text: 'south' }).cursor
  assert.throws(() => store.play.mark(another, 'wrong', prior.leaf, mark.id), { code: 'MESSAGE_OFF_PATH' })
  const updated = store.play.mark(another, 'old path', branch.leaf, mark.id)
  assert.equal(updated.cursor.leaf, another.leaf)
  assert.equal(store.play.open(updated.cursor, mark.id).leaf, branch.leaf)
})

test('Previous requests exclude private messages, alternate branches, foreign chats and invalid anchors', (t) => {
  const db = new DatabaseSync(':memory:')
  const store = new ChatStore(db)
  t.after(() => store.close())
  const chat = store.start(1, { actors: [], muted: [] })
  const root = store.play.append(chat, { kind: 'narrator', text: 'A' }).cursor
  const prior = store.play.append(root, { kind: 'narrator', text: 'Other branch' }).cursor
  const current = store.switchTo(prior, root.leaf!, false).cursor
  const second = store.play.append(current, { kind: 'narrator', text: 'B' }).cursor
  const foreign = store.start(1, { actors: [], muted: [] })
  const another = store.play.append(foreign, { kind: 'narrator', text: 'Other chat' }).cursor
  const add = db.prepare(
    'INSERT INTO prompt_receipts(message_id,chat_id,request,included,trigger,report) VALUES(?,?,?,?,?,?)',
  )
  for (const n of [root, prior, second, another])
    add.run(n.leaf!, n.id, 1, 1, 'normal', JSON.stringify({ tokens: n.leaf }))
  assert.equal(store.reports(second, second.leaf!, true)[0]?.tokens, root.leaf)
  assert.deepEqual(store.reports(second, prior.leaf!, true), [])
  assert.deepEqual(store.reports(second, another.leaf!, true), [])
  assert.deepEqual(store.reports(another, another.leaf!, true), [])
  const hidden = store.play.visibility(second, root.leaf!, true)
  assert.deepEqual(store.reports(hidden, second.leaf!, true), [])
})
