import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { type TestContext, test } from 'node:test'
import { contentText, fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai'
import { ChatStore } from '../src/chats/store.ts'
import { models } from '../src/providers/models.ts'
import { ChatSession } from '../src/runtime/session.ts'
import { DEFAULT_WORLD_ID, worldRules } from '../src/worlds/world.ts'

function setup(t: TestContext) {
  const db = new DatabaseSync(':memory:')
  const store = new ChatStore(db)
  const city = store.worlds.create('现代都市')
  const fantasy = store.worlds.create('魔法大陆')
  const original = models.getProvider('deepseek')
  const key = process.env.DEEPSEEK_API_KEY
  const fake = fauxProvider({ provider: 'deepseek', models: [{ id: 'demo' }] })
  fake.setResponses(['甲', '乙', '丙', '丁'].map((text) => fauxAssistantMessage(text)))
  models.setProvider(fake.provider)
  process.env.DEEPSEEK_API_KEY = 'fixture'
  t.after(() => {
    if (original) models.setProvider(original)
    if (key === undefined) delete process.env.DEEPSEEK_API_KEY
    else process.env.DEEPSEEK_API_KEY = key
    store.close()
  })
  return { db, store, city, fantasy, fake, session: new ChatSession(store) }
}

function history(session: ChatSession) {
  return session.agent.state.messages.filter((m) => m.role !== 'system').map((m) => contentText(m.content))
}

test('The default world supports branches without a story clock', async (t) => {
  const { db, store, session } = setup(t)
  assert.equal(session.currentWorldId, DEFAULT_WORLD_ID)
  assert.equal(session.syncWorldTime, false)
  assert.equal(worldRules(DEFAULT_WORLD_ID).allowBranches, true)
  assert.throws(() => store.worlds.update(DEFAULT_WORLD_ID, { name: '新名字' }))
  await session.ask('deepseek/demo', '开始')
  assert.throws(() => session.setTimeSync(true))
  await session.retry('deepseek/demo')
  assert.equal(store.branches(session.currentChat!).length, 2)
  assert.throws(() => db.exec('UPDATE chats SET world_id = NULL'))
  assert.throws(() => db.exec('UPDATE chats SET world_id = 999'))
  assert.throws(() => db.exec('UPDATE chats SET sync_world_time = 1'))
})

test('Switching worlds isolates context and chat lists and restores the last selection in each world', async (t) => {
  const { store, session, city, fantasy } = setup(t)
  session.useWorld(city.id)
  await session.ask('deepseek/demo', '都市剧情')
  const first = session.currentChat!
  session.clear()
  await session.ask('deepseek/demo', '都市另一段剧情')
  const second = session.currentChat!
  session.useWorld(fantasy.id)
  assert.deepEqual(history(session), [])
  assert.equal(session.listChats().length, 0)
  assert.throws(() => session.open(first.id), { code: 'CHAT_NOT_FOUND' })
  assert.deepEqual(store.transcript({ ...first, worldId: fantasy.id }), [])
  await session.ask('deepseek/demo', '魔法剧情')
  assert.deepEqual(history(new ChatSession(store)), ['魔法剧情', '丙'])
  session.useWorld(city.id)
  assert.equal(session.listChats().length, 2)
  assert.deepEqual(session.currentChat, second)
  assert.deepEqual(history(session), ['都市另一段剧情', '乙'])
  assert.throws(() => session.useWorld(999))
  assert.equal(session.currentWorldId, city.id)
  session.open(first.id)
  session.useWorld(fantasy.id)
  session.clear()
  session.useWorld(city.id)
  assert.deepEqual(history(session), ['都市剧情', '甲'])
  session.useWorld(fantasy.id)
  assert.deepEqual(history(session), [])
})

test('Custom worlds allow in-place edits while preventing regeneration and branch switching', async (t) => {
  const { store, city, fake, session } = setup(t)
  session.useWorld(city.id)
  await session.ask('deepseek/demo', '第一句')
  const earlier = session.currentChat!
  await session.ask('deepseek/demo', '第二句')
  const current = session.currentChat!
  await assert.rejects(session.retry('deepseek/demo'), { code: 'BRANCHING_DISABLED' })
  assert.equal(fake.state.callCount, 2)
  assert.throws(() => session.switchTo(earlier.leaf!), { code: 'BRANCHING_DISABLED' })
  assert.throws(() => store.branches(current), { code: 'BRANCHING_DISABLED' })
  assert.throws(
    () =>
      store.saveRound(current, undefined, [{ steps: [fauxAssistantMessage('备选')] }], current.worldId, undefined, 1),
    { code: 'BRANCHING_DISABLED' },
  )
  session.edit(earlier.leaf!, '改过的回复')
  assert.deepEqual(history(session), ['第一句', '改过的回复', '第二句', '乙'])
  assert.equal(session.currentChat?.leaf, current.leaf)
})

test('New chats in a custom world follow story time unless synchronization is disabled', async (t) => {
  const { store, session, city } = setup(t)
  const time = '2026-12-24T18:00:00+08:00'
  store.worlds.update(city.id, { worldTime: time, description: '海滨小城' })
  session.useWorld(city.id)
  assert.equal(session.syncWorldTime, true)
  assert.equal(session.worldTime, time)
  await session.ask('deepseek/demo', '第一段')
  const first = session.currentChat!
  session.setTimeSync(false)
  session.clear()
  await session.ask('deepseek/demo', '第二段')
  const next = '2026-12-25T12:00:00+08:00'
  store.worlds.update(city.id, { worldTime: next })
  assert.equal(session.worldTime, next)
  session.open(first.id)
  assert.equal(session.worldTime, null)
  assert.equal(new ChatSession(store).syncWorldTime, false)
  session.setTimeSync(true)
  assert.equal(session.worldTime, next)
  assert.equal(store.worlds.get(city.id).description, '海滨小城')
})

test('Concurrent sessions stay bound to their own worlds', async (t) => {
  const { session, store, city, fantasy } = setup(t)
  const other = new ChatSession(store)
  session.useWorld(city.id)
  other.useWorld(fantasy.id)
  const generating = session.ask('deepseek/demo', '都市')
  assert.throws(() => session.useWorld(fantasy.id), { code: 'SESSION_BUSY' })
  await generating
  await other.ask('deepseek/demo', '冒险')
  assert.equal(store.timeline.list(city.id)[0]?.title, '都市')
  assert.equal(store.timeline.list(fantasy.id)[0]?.title, '冒险')
})

test('Story time accepts fictional calendars, relative dates, and local dates without time zones', (t) => {
  const { store, session, fantasy } = setup(t)
  session.useWorld(fantasy.id)
  for (const worldTime of ['银月历四百年，冬至', '启程后第三天 · 黄昏', '2026-12-24', '2026-02-30 · 双月节', null]) {
    store.worlds.update(fantasy.id, { worldTime })
    assert.equal(session.worldTime, worldTime)
  }
})

test('Invalid world settings and attempts to enable branching through edits are rejected', (t) => {
  const { store, city } = setup(t)
  assert.throws(() => store.worlds.create('  '))
  assert.throws(() => store.worlds.create(' 现代都市 '))
  assert.throws(() => store.worlds.update(city.id, { allowBranches: true }))
  assert.throws(() => store.worlds.update(city.id, { worldTime: '  ' }))
  assert.throws(() => store.worlds.update(city.id, { worldTime: '清晨\n傍晚' }))
  assert.throws(() => store.worlds.update(city.id, { worldTime: '夜'.repeat(161) }))
  assert.deepEqual(store.worlds.get(city.id), city)
})
