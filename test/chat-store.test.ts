import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { type TestContext, test } from 'node:test'
import { contentText, fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai'
import { ChatStore } from '../src/chats/store.ts'
import { models } from '../src/providers/models.ts'
import { ChatSession } from '../src/runtime/session.ts'
import { installFixture } from './tool-fixture.ts'

const model = 'deepseek/test'

test('History and transcript each traverse the selected branch once', (t) => {
  const db = new DatabaseSync(':memory:')
  const store = new ChatStore(db)
  t.after(() => store.close())

  const question = { role: 'user' as const, content: '去哪里？', timestamp: 0 }
  const reply = fauxAssistantMessage('东京')
  let chat = store.saveRound(undefined, question, [{ steps: [reply] }], 1)
  for (let i = 1; i < 64; i++) chat = store.saveRound(chat, question, [{ steps: [reply] }], 1)
  const original = chat
  const other = fauxAssistantMessage('巴黎')
  for (let i = 0; i < 512; i++) chat = store.saveRound(chat, undefined, [{ steps: [other] }], 1, undefined, 1)

  // Count parent_id reads through a temporary view so the assertion is independent of machine speed.
  let reads = 0
  db.function('read_parent', (id) => {
    reads++
    return id
  })
  db.exec(`
    CREATE TEMP VIEW messages AS
    SELECT id, chat_id, read_parent(parent_id) AS parent_id, role, content, created_at, speaker_id, speaker_name, excluded,kind
    FROM main.messages
  `)

  const history = store.history(original)
  assert.equal(history.length, 128)
  assert.equal(history.at(-1)?.content, '东京')
  assert.ok(reads > 0 && reads <= 3 * history.length, `History traversal read ${reads} parent links.`)

  reads = 0
  const messages = store.transcript(original)
  assert.deepEqual(
    messages.map((m) => contentText(m.content)),
    history.map((m) => m.content),
  )
  assert.ok(reads > 0 && reads <= 3 * messages.length, `Transcript traversal read ${reads} parent links.`)
})

function setup(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'nobot-chat-'))
  const path = join(directory, 'nobot.sqlite')
  const original = models.getProvider('deepseek')
  const oldKey = process.env.DEEPSEEK_API_KEY
  const fake = fauxProvider({ provider: 'deepseek', models: [{ id: 'test' }] })
  models.setProvider(fake.provider)
  process.env.DEEPSEEK_API_KEY = 'fixture'
  const stores = new Set<ChatStore>()
  function connect() {
    const db = new DatabaseSync(path)
    const store = new ChatStore(db)
    stores.add(store)
    return { db, store, session: new ChatSession(store) }
  }
  t.after(() => {
    for (const store of stores) store.close()
    if (original) models.setProvider(original)
    if (oldKey === undefined) delete process.env.DEEPSEEK_API_KEY
    else process.env.DEEPSEEK_API_KEY = oldKey
    rmSync(directory, { recursive: true, force: true })
  })
  return { fake, connect, ...connect() }
}

function texts(session: ChatSession) {
  return session.agent.state.messages.filter((m) => m.role !== 'system').map((m) => contentText(m.content))
}

test('Regeneration adds one alternative, shared edits apply in place, and branches survive restarts', async (t) => {
  const { session, store, fake, connect } = setup(t)
  fake.setResponses(['去东京', '坐地铁', '去巴黎', '坐火车'].map((s) => fauxAssistantMessage(s)))
  await session.ask(model, '去哪里？')
  const tokyo = session.currentChat!.leaf!
  await session.ask(model, '怎么走？')
  const original = session.currentChat!.leaf!
  await session.retry(model, tokyo)
  assert.deepEqual(texts(session), ['去哪里？', '去巴黎'])
  assert.equal(store.history(session.currentChat!).length, 2)
  const paris = session.currentChat!.leaf!
  const root = Number(store.history(session.currentChat!)[0]?.id)
  assert.deepEqual(
    store.branches(session.currentChat!).map((b) => b.id),
    [original, paris],
  )
  store.close()

  const { session: reopened, store: disk } = connect()
  assert.deepEqual(texts(reopened), ['去哪里？', '去巴黎'])
  reopened.edit(root, '换个城市？')
  reopened.edit(paris, '去里昂')
  reopened.switchTo(original)
  assert.deepEqual(texts(reopened), ['换个城市？', '去东京', '怎么走？', '坐地铁'])
  reopened.switchTo(paris)
  assert.deepEqual(texts(reopened), ['换个城市？', '去里昂'])
  await reopened.ask(model, '怎么走？')
  assert.equal(disk.branches(reopened.currentChat!).length, 2)
  assert.deepEqual(texts(connect().session), ['换个城市？', '去里昂', '怎么走？', '坐火车'])
})

test('Switching replies restores tool pairs without replaying calls or duplicating system messages', async (t) => {
  const { fake, store, session, connect } = setup(t)
  installFixture(session)
  fake.setResponses([
    fauxAssistantMessage(fauxToolCall('fixture', {}), { stopReason: 'toolUse' }),
    fauxAssistantMessage('查询结果'),
    fauxAssistantMessage('另一种回答'),
  ])
  await session.ask(model, '结果呢？')
  const originalReply = session.currentChat!.leaf!
  assert.equal(store.history(session.currentChat!).length, 2)
  await session.retry(model)
  assert.deepEqual(texts(session), ['结果呢？', '另一种回答'])
  const other = connect().session
  let executions = 0
  other.agent.subscribe((e) => {
    if (e.type === 'tool_execution_start') executions++
  })
  other.switchTo(originalReply)
  other.edit(originalReply, '刚才的查询结果')
  const saved = connect().session.agent.state.messages
  assert.deepEqual(
    saved.map((m) => m.role),
    ['system', 'user', 'assistant', 'toolResult', 'assistant'],
  )
  const call = saved[2]
  const result = saved[3]
  assert.ok(call?.role === 'assistant' && result?.role === 'toolResult')
  const block = call.content[0]
  assert.equal(block?.type, 'toolCall')
  assert.equal(result.toolCallId, block.id)
  assert.equal(contentText(result.content), 'fixture response')
  assert.equal(contentText(saved.at(-1)!.content), '刚才的查询结果')
  assert.equal(executions, 0)
  assert.equal(fake.state.callCount, 3)
})

test('Cancelled and failed turns leave chats unchanged and failed retries preserve the original branch', async (t) => {
  const { session, fake, connect } = setup(t)
  fake.setResponses(['', '原回复', '', ''].map((s) => fauxAssistantMessage(s)))
  await assert.rejects(session.ask(model, '首次失败'))
  assert.equal(session.listChats().length, 0)
  await session.ask(model, '最初的问题')
  const cursor = session.currentChat
  await assert.rejects(session.retry(model))
  await assert.rejects(session.ask(model, '失败'))
  const off = session.agent.subscribe((event) => {
    if (event.type === 'turn_start') session.stop()
  })
  await assert.rejects(session.ask(model, '停止'), { code: 'GENERATION_CANCELLED' })
  off()
  assert.deepEqual(session.currentChat, cursor)
  const reopened = connect().session
  assert.deepEqual(reopened.currentChat, cursor)
  assert.deepEqual(texts(reopened), ['最初的问题', '原回复'])
  assert.deepEqual(texts(session), texts(reopened))
})

test('Clearing leaves the old chat available and prevents edits or jumps across chats', async (t) => {
  const { session, fake, connect } = setup(t)
  fake.setResponses(['回答 A', '回答 B'].map((s) => fauxAssistantMessage(s)))
  await session.ask(model, '问题 A')
  const first = session.currentChat!
  session.clear()
  assert.deepEqual(texts(connect().session), [])
  assert.equal(session.listChats().length, 1)
  await session.ask(model, '问题 B')
  const second = session.currentChat!
  assert.throws(() => session.switchTo(first.leaf!))
  assert.throws(() => session.edit(first.leaf!, '错误编辑'))
  await assert.rejects(session.retry(model, first.leaf!))
  assert.deepEqual(texts(session), ['问题 B', '回答 B'])
  session.open(first.id)
  assert.deepEqual(texts(connect().session), ['问题 A', '回答 A'])
  assert.notEqual(first.id, second.id)
})

test('Stale writes roll back atomically and reopening loads the latest branch', async (t) => {
  const { session, db, fake, connect } = setup(t)
  fake.setResponses(['第一条', '新回答', '过期回答'].map((s) => fauxAssistantMessage(s)))
  await session.ask(model, '你好')
  const stale = connect().session
  await session.retry(model)
  await assert.rejects(stale.ask(model, '过期问题'), { code: 'CHAT_REOPEN_REQUIRED' })
  assert.equal(db.prepare('SELECT count(*) AS n FROM messages').get()?.n, 3)
  assert.equal(db.prepare('SELECT count(*) AS n FROM reply_steps').get()?.n, 2)
  assert.deepEqual(texts(stale), ['你好', '第一条'])
  stale.open(session.currentChat!.id)
  assert.deepEqual(texts(stale), ['你好', '新回答'])
})
