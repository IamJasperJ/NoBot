import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { type TestContext, test } from 'node:test'
import { contentText, fauxProvider, fauxToolCall, fauxAssistantMessage as say } from '@earendil-works/pi-ai'
import { shouldWriteOnly } from '../shared/group.ts'
import { greetingsFor } from '../src/chats/greetings.ts'
import { planSpeakers } from '../src/chats/group.ts'
import { ChatStore } from '../src/chats/store.ts'
import { models } from '../src/providers/models.ts'
import { ChatSession } from '../src/runtime/session.ts'
import { installFixture } from './tool-fixture.ts'

const model = 'deepseek/group'
function setup(t: TestContext) {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  const saved = models.getProvider('deepseek')
  const fake = fauxProvider({ provider: 'deepseek', models: [{ id: 'group' }] })
  const key = process.env.DEEPSEEK_API_KEY
  models.setProvider(fake.provider)
  process.env.DEEPSEEK_API_KEY = 'fake'
  t.after(() => {
    if (key === undefined) delete process.env.DEEPSEEK_API_KEY
    else process.env.DEEPSEEK_API_KEY = key
    if (saved) models.setProvider(saved)
    store.close()
  })
  const al = store.characters.create({
    name: '小艾',
    greeting: '欢迎，{{user}}。',
    alternateGreetings: ['我叫{{char}}。'],
  })
  const bo = store.characters.create({ name: '阿波' })
  const me = store.characters.create({ name: '扬' })
  const roster = { player: me.id, actors: [al.id, bo.id], muted: [] as string[] }
  return { store, al, bo, me, fake, roster }
}

test('Group replies retain speakers and tools, support retries, and omit temporary prompts', async (t) => {
  const { store, fake, roster } = setup(t)
  const chat = store.start(1, roster, { mode: 'all' }, 0)
  const session = new ChatSession(store, chat)
  installFixture(session)
  const speakers: string[] = []
  session.onSpeaker(({ name }) => speakers.push(name!))
  fake.setResponses([
    say(fauxToolCall('fixture', {}), { stopReason: 'toolUse' }),
    say('第一人'),
    (ctx) => {
      const previous = ctx.messages.at(-2)!
      assert.equal(contentText(previous.content), '小艾: 第一人')
      assert.equal(contentText(ctx.messages.at(-1)!.content), '[Write the next reply only as 阿波.]')
      assert.ok(!ctx.messages.some((m) => m.role === 'toolResult'))
      assert.ok(!ctx.messages.some((m) => m.role === 'assistant' && m.content.some((b) => b.type === 'toolCall')))
      return say('第二人')
    },
    say('换个说法'),
    say('继续说'),
  ])
  await session.ask(model, '早安')
  const history = session.history()
  assert.deepEqual(
    history.map((m) => [m.speakerName, m.content]),
    [
      ['小艾', '欢迎，扬。'],
      ['扬', '早安'],
      ['小艾', '第一人'],
      ['阿波', '第二人'],
    ],
  )
  assert.deepEqual(speakers, ['小艾', '阿波'])
  const second = session.currentChat!.leaf!
  const transcript = store.transcript(session.currentChat!)
  assert.deepEqual(
    transcript.map((m) => m.role),
    ['assistant', 'user', 'assistant', 'toolResult', 'assistant', 'assistant'],
  )
  assert.deepEqual(
    JSON.parse(JSON.stringify(session.agent.state.messages.filter((m) => m.role !== 'system'))),
    transcript,
  )
  await session.retry(model)
  assert.deepEqual(
    session.history().map((m) => m.content),
    ['欢迎，扬。', '早安', '第一人', '换个说法'],
  )
  session.switchTo(second)
  await session.follow(model, session.participants.find((p) => p.data.name === '小艾')!.id)
  assert.deepEqual(
    session.history().map((m) => m.content),
    ['欢迎，扬。', '早安', '第一人', '第二人', '继续说'],
  )
  assert.equal(new ChatSession(store).branches().length, 2)
})

test('Failure or cancellation during the second reply rolls back the entire group turn', async (t) => {
  const { store, fake, roster } = setup(t)
  const chat = store.start(1, roster, { mode: 'all' }, null)
  const session = new ChatSession(store, chat)
  fake.setResponses([say('正常'), say(''), say('正常')])
  await assert.rejects(session.ask(model, '失败'), { code: 'EMPTY_MODEL_REPLY' })
  assert.deepEqual(session.history(), [])
  session.onSpeaker(({ index }) => {
    if (index === 1) session.stop()
  })
  await assert.rejects(session.ask(model, '取消'), { code: 'GENERATION_CANCELLED' })
  assert.deepEqual(session.history(), [])
  assert.deepEqual(session.currentChat, chat)
  assert.equal(session.agent.state.messages.length, 1)
})

test('Group mode, mentions, muting, and role changes preserve membership on invalid updates', async (t) => {
  const { store, fake, roster, bo, al } = setup(t)
  let chat = store.start(1, roster, {}, null)
  const session = new ChatSession(store, chat)
  fake.setResponses(Array.from({ length: 6 }, (_, i) => say(String(i))))
  await session.ask(model, '1')
  await session.ask(model, '2')
  await session.ask(model, '@阿波 3')
  assert.deepEqual(
    session
      .history()
      .filter((m) => m.role === 'assistant')
      .map((m) => m.speakerName),
    ['小艾', '阿波', '阿波'],
  )
  chat = store.configure(session.currentChat!, {}, { ...roster, muted: [bo.id] })
  const silent = new ChatSession(store, chat)
  await silent.ask(model, '4')
  await silent.ask(model, '5')
  assert.equal(silent.history().at(-1)?.speakerName, '小艾')
  assert.throws(() => store.configure(silent.currentChat!, { title: '错误标题' }, { ...roster, player: al.id }), {
    code: 'DUPLICATE_CHAT_ROLE',
  })
  chat = store.configure(silent.currentChat!, { mode: 'manual' })
  assert.notEqual(store.options(chat).title, '错误标题')
  const manual = new ChatSession(store, chat)
  await assert.rejects(manual.ask(model, '6'), { code: 'MANUAL_SPEAKER_REQUIRED' })
  await manual.ask(model, '6', manual.participants.find((p) => p.characterId === bo.id)!.id)
  assert.equal(manual.history().at(-1)?.speakerName, '阿波')
  assert.equal(fake.state.callCount, 6)
})
test('Each group member opens once in roster order using their own greetings and macros', (t) => {
  const { store, fake, al, bo, roster } = setup(t)
  store.characters.update(bo.id, { alternateGreetings: ['<BOT> 等着 {{notChar}}。{{groupNotMuted}}'] })
  const absent = store.characters.create({ name: '路人' })
  const chat = store.start(1, { ...roster, actors: [bo.id, al.id, absent.id], muted: [bo.id] })
  const history = store.history(chat)
  assert.deepEqual(
    history.map((m) => m.speakerName),
    ['阿波', '小艾'],
  )
  assert.equal(history[0]?.content, '阿波 等着 小艾, 路人, 扬。小艾, 路人')
  assert.match(String(history[1]!.content), /^(欢迎，扬。|我叫小艾。)$/)
  const choices = greetingsFor(store.participants.list(chat), false, '')
  assert.equal(choices.opening(undefined, () => 0)[1]?.text, '欢迎，扬。')
  assert.equal(choices.opening(undefined, () => 0.99)[1]?.text, '我叫小艾。')
  assert.equal(fake.state.callCount, 0)
})

test('World greetings use public profiles and world overrides without exposing private details', (t) => {
  const { store, me, al, roster } = setup(t)
  store.characters.update(me.id, { description: '隐藏档案', publicDescription: '渔民' })
  store.characters.update(al.id, {
    description: '私有档案',
    publicDescription: '医生',
    greeting: '{{persona}} {{char}} {{description}}',
  })
  const world = store.worlds.create('港湾')
  const member = store.cast.add(world.id, al.id)
  store.cast.add(world.id, me.id)
  store.cast.update(world.id, al.id, { name: '小白' }, member.revision)
  const chat = store.start(world.id, { ...roster, actors: [al.id] })
  assert.equal(store.history(chat)[0]?.content, '渔民 小白 医生')
  assert.throws(() => store.chooseGreeting(chat, 1), { code: 'BRANCHING_DISABLED' })
})

test('Explicit mentions respect input order, full names, one-turn unmuting and manual follow-up selection', async (t) => {
  const { store, fake } = setup(t)
  const actors = ['Alice', 'Alice Chen', '小白'].map((name) => store.characters.create({ name }).id)
  const chat = store.start(1, { actors, muted: actors.slice(1) }, { mode: 'manual' }, null)
  const session = new ChatSession(store, chat)
  const members = session.participants
  const [alice, chen, bai] = members.map((member) => member.id)
  const text = '@小白，@Alice Chen @小白'
  assert.equal(shouldWriteOnly('manual', members, text), false)
  assert.equal(shouldWriteOnly('manual', members, 'alice@example.com'), true)
  assert.equal(shouldWriteOnly('manual', members, ''), false)
  const images = [`/api/images/${'a'.repeat(64)}`]
  assert.equal(shouldWriteOnly('manual', members, '', images), true)
  assert.equal(shouldWriteOnly('manual', members, text, images), false)
  assert.equal(shouldWriteOnly('all', members.slice(1), '', images), true)
  assert.equal(shouldWriteOnly('all', members.slice(1), '你好'), true)
  assert.equal(shouldWriteOnly('all', [], '你好'), false)
  assert.deepEqual(session.preview(model, { type: 'ask', text }).speakers, [bai, chen])
  assert.deepEqual(session.preview(model, { type: 'ask', text, target: alice }).speakers, [alice])
  fake.setResponses([say('first'), say('second'), say('third')])
  await session.ask(model, text)
  assert.deepEqual(session.preview(model, { type: 'follow' }).speakers, [alice])
  await session.follow(model)
  assert.deepEqual(
    session
      .history()
      .slice(1)
      .map((line) => line.speakerId),
    [bai, chen, alice],
  )
})

test('Natural order resolves whole words before spontaneous replies and favors willing members when rolls miss', (t) => {
  const { store } = setup(t)
  const actors = ['Alice', 'Bob Brown', 'Carol'].map((name) => store.characters.create({ name, talkativeness: 0 }).id)
  const chat = store.start(1, { actors, muted: [] }, { mode: 'natural' })
  const members = store.participants.list(chat)
  const [alice, bob, carol] = members
  const speakers = (text: string, allowSelfReplies = false) =>
    planSpeakers(members, 'natural', alice!.id, undefined, text, {
      last: 'Alice and Bob',
      allowSelfReplies,
      random: () => 0.95,
    }).map((pair) => pair.assistant?.data.name)
  assert.deepEqual(speakers('BROWN, Alice, Bob, Caroline'), ['Bob Brown', 'Alice'])
  assert.deepEqual(speakers(''), ['Bob Brown'])
  assert.deepEqual(speakers('', true), ['Alice', 'Bob Brown'])
  bob!.data.talkativeness = 0.1
  assert.deepEqual(speakers('hello'), ['Bob Brown'])
  for (const member of members) member.data.talkativeness = 1
  assert.deepEqual(speakers('hello'), ['Carol', 'Bob Brown', 'Alice'])
  const spoken = new Set([alice!.id, bob!.id, carol!.id])
  const next = planSpeakers(members, 'pooled', carol!.id, undefined, '', { spoken, random: () => 0.99 })
  assert.equal(next[0]?.assistant?.id, bob!.id)
})
