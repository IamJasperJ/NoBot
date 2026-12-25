import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { type TestContext, test } from 'node:test'
import { contentText, fauxProvider, fauxToolCall, fauxAssistantMessage as say } from '@earendil-works/pi-ai'
import { greetingsFor } from '../src/chats/greetings.ts'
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
