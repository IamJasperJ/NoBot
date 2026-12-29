import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { localReply } from '../src/chats/message.ts'
import { ChatStore } from '../src/chats/store.ts'
import { createWorkspace } from '../src/server/workspace.ts'

test('World search matches visible terms across messages and skips private, hidden and unselected text', async (t) => {
  const db = new DatabaseSync(':memory:')
  const store = new ChatStore(db)
  t.after(() => store.close())
  const actor = store.characters.create({ name: 'Rin' })
  const other = store.characters.create({ name: 'Mia' })
  const roster = { actors: [actor.id], muted: [] }
  const world = store.worlds.create('Other')
  store.cast.add(world.id, actor.id)
  store.start(world.id, roster, { title: 'Other world' }, 'Alpha in another world')
  let chat = store.start(1, roster, { title: 'Library' })
  const speaker = store.participants.list(chat)[0]
  chat = store.saveRound(
    chat,
    { role: 'user', content: 'Alpha 入口', timestamp: 1 },
    [{ speaker, steps: [localReply('discarded alternative')] }],
    1,
  )
  const original = chat.leaf!
  chat = store.saveRound(
    chat,
    undefined,
    [{ speaker, steps: [localReply(`${'b'.repeat(400)} KEYWORD ${'a'.repeat(400)}`)] }],
    1,
    undefined,
    store.questionFor(chat, original),
  )
  const selected = chat.leaf
  chat = store.play.append(chat, { kind: 'comment', text: 'private' }).cursor
  chat = store.play.append(chat, { kind: 'player', text: 'invisible' }).cursor
  chat = store.play.visibility(chat, chat.leaf!, true)
  store.start(1, { actors: [other.id], muted: [] }, { title: 'Unrelated' }, 'other speaker')
  const find = (q: string) => store.timeline.searchWorld(1, { q })
  assert.equal((await find('入口'))[0]?.id, chat.id)
  assert.equal((await find('library'))[0]?.messageId, null)
  const matches = await find('alpha keyword')
  assert.equal(matches.length, 1)
  assert.equal(matches[0]?.messageId, selected)
  assert.match(matches[0]!.preview!, /KEYWORD/)
  assert.ok(matches[0]!.preview!.length <= 182)
  for (const term of ['discarded', 'private', 'invisible', 'another world', 'alpha unrelated', 'alpha speaker'])
    assert.deepEqual(await find(term), [])
  assert.deepEqual(await store.timeline.searchWorld(1, { q: 'keyword', character: other.id }), [])
  assert.equal((await store.timeline.searchWorld(1, { q: 'keyword', character: actor.id })).length, 1)
  store.switchTo(chat, original, false)
  assert.equal((await find('discarded'))[0]?.messageId, original)
  assert.deepEqual(await find('keyword'), [])
})

test('Search pages use stable chat keys, reject foreign cursors and leave the title-only list unchanged', async (t) => {
  const db = new DatabaseSync(':memory:')
  const store = new ChatStore(db)
  const service = createWorkspace(store)
  t.after(() => service.close())
  const actor = store.characters.create({ name: 'One' })
  for (let i = 1; i <= 72; i++)
    store.start(1, { actors: [actor.id], muted: [] }, { title: `Chat ${i}` }, i % 2 ? 'target' : 'no')
  db.exec('UPDATE chats SET updated_at=100')
  const base = 'http://localhost/api/worlds/1'
  const find = (query: string) => service.app.request(`${base}/search?${query}`)
  const list = await service.app.request(`${base}/chats?q=target`)
  assert.deepEqual(await list.json(), [])
  const first = await find('q=target&limit=4')
  const ids = async (response: Response) => ((await response.json()) as { id: number }[]).map((r) => r.id)
  assert.deepEqual(await ids(first), [71, 69, 67, 65])
  assert.equal(first.headers.get('X-NoBot-Next'), '65')
  const rest = await find('q=target&after=65&limit=32')
  assert.deepEqual(
    await ids(rest),
    Array.from({ length: 32 }, (_, i) => 63 - i * 2),
  )
  assert.equal(rest.headers.get('X-NoBot-Next'), null)
  const foreign = store.start(store.worlds.create('Remote').id, { actors: [], muted: [] })
  assert.equal((await find(`q=target&after=${foreign.id}`)).status, 400)
  assert.equal((await find('q=%20')).status, 400)
})

test('Long searches yield to cancellation even when the query does not match', async (t) => {
  const db = new DatabaseSync(':memory:')
  const store = new ChatStore(db)
  t.after(() => store.close())
  const chat = store.start(1, { actors: [], muted: [] })
  db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<30000)
 INSERT INTO messages(id,chat_id,parent_id,role,content,created_at)
 SELECT i,${chat.id},nullif(i-1,0),'user',printf('%080d',i),i FROM n;
 UPDATE chats SET active_leaf_id=30000 WHERE id=${chat.id}`)
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(store.timeline.searchWorld(1, { q: 'missing' }, controller.signal), { name: 'AbortError' })
  const pending = new AbortController()
  setImmediate(() => pending.abort())
  await assert.rejects(store.timeline.searchWorld(1, { q: 'missing' }, pending.signal), { name: 'AbortError' })
  assert.deepEqual(await store.timeline.searchWorld(1, { q: 'missing' }), [])
})

test('Search crosses segment batches and discards results invalidated during a yield', async (t) => {
  const db = new DatabaseSync(':memory:')
  const store = new ChatStore(db)
  t.after(() => store.close())
  const chat = store.start(1, { actors: [], muted: [] }, { title: 'A' })
  // Simulate two siblings per step. Only the even IDs are on the active path.
  db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<800)
 INSERT INTO messages(id,chat_id,parent_id,role,content,created_at)
 SELECT i,${chat.id},nullif(((i-1)/2)*2,0),'assistant',
    CASE WHEN i=2 THEN 'oldest' WHEN i%2=1 THEN 'unselected' ELSE 'visible' END,i FROM n;
 UPDATE chats SET active_leaf_id=800 WHERE id=${chat.id}`)
  assert.equal((await store.timeline.searchWorld(1, { q: 'oldest' }))[0]?.messageId, 2)
  assert.deepEqual(await store.timeline.searchWorld(1, { q: 'unselected' }), [])
  const live = store.cursor(chat.id)
  assert.equal(store.timeline.search(live, 'oldest', false)[0]?.id, 2)
  const newer = store.start(1, { actors: [], muted: [] }, { title: 'title' })
  const active = store.play.append(newer, { kind: 'player', text: 'temporary' }).cursor
  // Force a scheduling boundary after the match, independent of host speed.
  let time = 0
  const timer = t.mock.method(performance, 'now', () => {
    time += 5
    return time
  })
  const query = store.timeline.searchWorld(1, { q: 'temporary' })
  timer.mock.restore()
  store.play.visibility(active, active.leaf!, true)
  await assert.rejects(query, { code: 'CHAT_REVISION_CONFLICT' })
  assert.deepEqual(await store.timeline.searchWorld(1, { q: 'temporary' }), [])
})
