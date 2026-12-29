import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { ChatStore } from '../src/chats/store.ts'

test('Opening an empty database initializes the schema and default world exactly once', (t) => {
  const db = new DatabaseSync(':memory:')
  const store = new ChatStore(db)
  t.after(() => store.close())
  assert.deepEqual(store.characters.list(), [])
  assert.equal(store.worlds.list().length, 1)
  assert.deepEqual(store.timeline.list(1), [])
  const person = store.characters.create({ name: '风' })
  const world = store.worlds.create('冬')
  store.cast.add(world.id, person.id)
  const chat = store.start(world.id, { actors: [person.id], muted: [] }, { mode: 'natural' }, '还好吗')
  const writes = () => db.prepare('SELECT total_changes() AS n').get()?.n
  const before = writes()
  const reopened = new ChatStore(db)
  assert.equal(writes(), before)
  assert.equal(reopened.worlds.list().length, 2)
  assert.equal(reopened.participants.list(chat)[0]?.data.name, '风')
  assert.equal(reopened.options(chat).mode, 'natural')
  assert.equal(reopened.timeline.page(chat)[0]?.content, '还好吗')
  assert.equal(reopened.atlas.view(world.id).locations[0]?.chatId, chat.id)
  assert.equal(reopened.atlas.view(world.id).current, chat.id)
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
  assert.equal(db.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok')
})

test('Map selection, discoveries, and story time survive location changes and restarts', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'nobot-map-'))
  const connect = () => new ChatStore(new DatabaseSync(join(dir, 'nobot.sqlite')))
  const first = connect()
  let active = first
  t.after(() => {
    active.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const worldId = first.worlds.create('测试世界', '', '第三天').id
  const roster = { actors: [], muted: [] }
  const rooms = ['甲', '乙', '丙'].map((title) => {
    const chat = first.start(worldId, roster, { title })
    const point = first.atlas.writePoint(chat, { name: title, x: 10, y: 20, detail: title, required: 0 })
    return { chat, point }
  })
  const locked = first.start(worldId, roster, { title: '目标' })
  const target = first.atlas.writePoint(locked, { name: '目标', x: 50, y: 50, detail: '已解锁', required: 3 })
  first.activate(worldId, null)
  const map = first.atlas.view(worldId)
  assert.equal(map.locations.length, 4)
  assert.equal(map.current, null)
  assert.equal(map.image, null)
  assert.equal(first.selectedChatId(worldId), null)
  assert.equal(first.atlas.points(locked)[0]?.remaining, 3)
  assert.throws(() => first.atlas.observe(locked, target), { code: 'LANDMARK_LOCKED' })
  for (const { chat, point } of rooms) {
    first.activate(worldId, chat.id)
    assert.equal(first.atlas.view(worldId).current, chat.id)
    const seen = first.atlas.observe(chat, point)
    assert.deepEqual(first.atlas.observe(chat, point), seen)
  }
  const last = rooms.at(-1)!.chat.id
  first.close()
  const second = connect()
  active = second
  const resumed = second.atlas.view(worldId)
  assert.equal(second.selectedChatId(worldId), last)
  assert.equal(resumed.current, last)
  assert.equal(resumed.items.length, 3)
  assert.equal(second.worlds.get(worldId).worldTime, '第三天')
  second.activate(worldId, locked.id)
  assert.equal(second.atlas.observe(locked, target).detail, '已解锁')
  const other = second.start(second.worlds.create('另一世界').id, roster)
  assert.equal(second.atlas.view(other.worldId).items.length, 0)
  assert.throws(() => second.atlas.observe(other, target))
  assert.throws(() => second.atlas.view(1))
  assert.equal(second.atlas.view(worldId).items.length, 4)
})

test('The map follows chat selection, clearing, and deletion without redundant writes', (t) => {
  const db = new DatabaseSync(':memory:')
  const store = new ChatStore(db)
  t.after(() => store.close())
  const world = store.worlds.create('我的家').id
  const bedroom = store.start(world, { actors: [], muted: [] }, { title: '卧室' })
  const office = store.start(world, { actors: [], muted: [] }, { title: '书房' })
  const current = () => store.atlas.view(world).current
  assert.equal(current(), office.id)
  store.activate(world, bedroom.id)
  const writes = () => db.prepare('SELECT total_changes() AS n').get()?.n
  const before = writes()
  store.activate(world, bedroom.id)
  assert.equal(writes(), before)
  assert.equal(current(), bedroom.id)
  store.newChat(world)
  assert.equal(current(), null)
  store.open(office.id, world)
  assert.equal(current(), office.id)
  store.remove(office)
  assert.equal(current(), null)
  assert.deepEqual(
    store.atlas.view(world).locations.map((l) => l.name),
    ['卧室'],
  )
})

test('Chat lists avoid parent lookups and pagination bounds history traversal', (t) => {
  const db = new DatabaseSync(':memory:')
  const store = new ChatStore(db)
  t.after(() => store.close())
  const { id: chatId } = store.start(1, { player: null, actors: [], muted: [] })
  db.exec(`WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<20000)
    INSERT INTO messages(id,chat_id,role,parent_id,created_at,content)
    SELECT x,${chatId},CASE WHEN x%2=0 THEN 'assistant' ELSE 'user' END,nullif(x-1,0),x,'测试'||x FROM n;
    UPDATE chats SET active_leaf_id=20000 WHERE id=${chatId}`)
  let visited = 0
  db.function('parent', (id) => {
    visited++
    return id
  })
  db.exec(`CREATE TEMP VIEW messages AS
    SELECT id,chat_id,role,content,created_at,speaker_id,speaker_name,edited_at,starred,kind,excluded,parent(parent_id) AS parent_id
    FROM main.messages`)
  const current = store.cursor(chatId)
  for (let i = 0; i < 24; i++) assert.equal(store.timeline.list(1)[0]?.preview, '测试20000')
  assert.equal(visited, 0)
  assert.equal(store.prompts.timing(current, 0).turn, 10000)
  assert.equal(visited, 0)
  assert.equal(store.prompts.timing(current, 5).turn, 10000)
  assert.ok(visited <= 32, `The five-message cooldown check read ${visited} parent links.`)
  visited = 0
  const latest = store.timeline.page(current)
  assert.equal(latest.length, 60)
  assert.equal(latest[0]?.id, 19941)
  assert.ok(visited <= 180, `Loading the first page read ${visited} parent links.`)
  visited = 0
  assert.equal(store.timeline.page(current, latest[0]!.id).at(-1)?.id, 19940)
  assert.ok(visited <= 181)
})
