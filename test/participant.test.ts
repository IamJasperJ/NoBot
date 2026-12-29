import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { type TestContext, test } from 'node:test'
import { contentText, fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai'
import { ChatStore } from '../src/chats/store.ts'
import { ChatSession } from '../src/runtime/session.ts'
import { modelFixture } from './model-fixture.ts'
import { installFixture } from './tool-fixture.ts'

const installModel = modelFixture([{ id: 'demo' }])

const model = 'deepseek/demo'

function setup(t: TestContext) {
  const db = new DatabaseSync(':memory:')
  const store = new ChatStore(db)
  const fake = installModel(t)
  t.after(() => store.close())
  const alice = store.characters.create({ name: 'Alice', personality: '好奇', description: '旅行者' })
  const bob = store.characters.create({ name: 'Bob' })
  const player = store.characters.create({ name: 'Jasper' })
  const session = new ChatSession(store)
  return { db, store, fake, alice, bob, player, session }
}

test('The shared agent resolves identity per world and chat and preserves it across tool calls', async (t) => {
  const { store, fake, session, alice, player } = setup(t)
  const world = store.worlds.create('王城')
  store.cast.add(world.id, alice.id)
  store.cast.add(world.id, player.id)
  store.cast.update(world.id, alice.id, { description: '药剂师' })
  session.useWorld(world.id)
  session.changeParticipant({ type: 'select', controller: 'human', characterId: player.id })
  session.changeParticipant({ type: 'select', controller: 'ai', characterId: alice.id })
  const ai = session.participants.find((p) => p.controller === 'ai')!
  session.changeParticipant({ type: 'edit', participantId: ai.id, patch: { personality: '谨慎' } })
  installFixture(session)
  const prompts: string[] = []
  fake.setResponses([
    (context) => {
      prompts.push(context.messages.map((m) => contentText(m.content)).join('\n'))
      return fauxAssistantMessage(fauxToolCall('fixture', {}), { stopReason: 'toolUse' })
    },
    (context) => {
      prompts.push(
        context.messages
          .slice(0, -2)
          .map((m) => contentText(m.content))
          .join('\n'),
      )
      assert.equal(context.messages.at(-1)?.role, 'toolResult')
      return fauxAssistantMessage('早安！')
    },
  ])
  const chunks: string[] = []
  const unsubscribe = session.onText((text) => chunks.push(text))
  await session.ask(model, '早上好')
  unsubscribe()
  assert.equal(chunks.join(''), '早安！')
  assert.equal(prompts[0], prompts[1])
  assert.match(prompts[0]!, /Alice.*Jasper.*药剂师.*谨慎/s)
  assert.equal(store.characters.get(alice.id).description, '旅行者')
  assert.equal(store.cast.get(world.id, alice.id).data.personality, '好奇')
  assert.deepEqual(
    session.history().map((m) => [m.role, m.speakerName, m.content]),
    [
      ['user', 'Jasper', '早上好'],
      ['assistant', 'Alice', '早安！'],
    ],
  )
  const reopened = new ChatSession(store)
  assert.equal(reopened.history()[1]?.speakerId, ai.id)
  assert.equal(reopened.participants.find((p) => p.id === ai.id)?.data.personality, '谨慎')
  assert(!JSON.stringify(reopened.agent.state.messages).includes('谨慎'))
  reopened.changeParticipant({ type: 'reset', participantId: ai.id })
  assert.equal(reopened.participants.find((p) => p.id === ai.id)?.data.personality, '好奇')
})

test('Retries respect the original speaker and current human control after role changes', async (t) => {
  const { store, fake, session, alice, bob } = setup(t)
  session.changeParticipant({ type: 'select', controller: 'ai', characterId: alice.id })
  const id = session.participants[0]!.id
  fake.setResponses([
    fauxAssistantMessage('原回答'),
    (context) => {
      const previous = context.messages.find((m) => m.role === 'assistant')!
      assert.equal(contentText(previous.content), 'Alice: 原回答')
      assert.match(contentText(context.messages[0]!.content), /Write Bob's next reply/)
      assert.equal(contentText(context.messages.at(-1)!.content), '继续')
      return fauxAssistantMessage('另一人')
    },
    (context) => {
      assert.match(contentText(context.messages[0]!.content), /Write 小艾's next reply/)
      assert.equal(contentText(context.messages.at(-1)!.content), '问题')
      return fauxAssistantMessage('备选')
    },
  ])
  await session.ask(model, '问题')
  const first = session.currentChat!.leaf!
  store.characters.update(alice.id, { name: '小艾' })
  session.changeParticipant({ type: 'select', controller: 'ai', characterId: bob.id })
  await session.ask(model, '继续')
  const second = session.currentChat!.leaf!
  await session.retry(model, first)
  assert.equal(session.history()[1]?.speakerId, id)
  assert.equal(session.history()[1]?.speakerName, '小艾')
  assert.equal(session.participants.find((p) => p.controller === 'ai')?.characterId, bob.id)
  session.switchTo(second)
  assert.deepEqual(
    session.history().map((m) => m.speakerName),
    [null, 'Alice', null, 'Bob'],
  )
  session.changeParticipant({ type: 'select', controller: 'human', characterId: alice.id })
  await assert.rejects(session.retry(model, first), { code: 'SPEAKER_PLAYER_CONTROLLED' })
  assert.equal(fake.state.callCount, 3)
})

test('World identities remain separate and invalid changes roll back without duplicating participants', (t) => {
  const { store, session, alice, bob } = setup(t)
  const city = store.worlds.create('都市')
  session.useWorld(city.id)
  assert.throws(() => session.changeParticipant({ type: 'select', controller: 'ai', characterId: alice.id }))
  assert.equal(session.listChats().length, 0)
  store.cast.add(city.id, alice.id)
  session.changeParticipant({ type: 'select', controller: 'ai', characterId: alice.id })
  const person = session.participants[0]!
  session.changeParticipant({ type: 'select', controller: 'human', characterId: alice.id })
  assert.equal(session.participants.length, 1)
  assert.equal(session.participants[0]?.id, person.id)
  assert.equal(session.participants[0]?.controller, 'human')
  assert.throws(() => session.changeParticipant({ type: 'select', controller: 'human', characterId: bob.id }))
  assert.throws(() => session.changeParticipant({ type: 'edit', participantId: person.id, patch: { id: 'invalid' } }))
  assert.equal(session.participants[0]?.controller, 'human')
  session.useWorld(1)
  assert.equal(session.participants.length, 0)
  session.changeParticipant({ type: 'select', controller: 'ai', characterId: alice.id })
  assert.notEqual(session.participants[0]?.id, person.id)
  assert.throws(() => session.changeParticipant({ type: 'reset', participantId: person.id }))
  session.changeParticipant({ type: 'select', controller: 'ai', characterId: null })
  assert.equal(session.participants[0]?.controller, null)
})

test('Participant updates enforce chat revisions, generation locks, and speaker ownership', async (t) => {
  const { session, store, alice, bob, fake } = setup(t)
  session.changeParticipant({ type: 'select', controller: 'ai', characterId: alice.id })
  const stale = new ChatSession(store)
  const old = session.participants[0]!
  session.changeParticipant({ type: 'select', controller: 'ai', characterId: bob.id })
  assert.throws(() => stale.changeParticipant({ type: 'select', controller: 'human', characterId: alice.id }), {
    code: 'STALE_CHAT',
  })
  session.clear()
  session.changeParticipant({ type: 'select', controller: 'ai', characterId: alice.id })
  const pair = [fauxAssistantMessage('测试')]
  assert.throws(
    () =>
      store.saveRound(
        session.currentChat,
        { role: 'user', content: '问', timestamp: 1 },
        [{ speaker: old, steps: pair }],
        1,
      ),
    /The speaker does not belong to this chat/,
  )
  assert.deepEqual(session.history(), [])
  fake.setResponses(pair)
  const pending = session.ask(model, '测试问题')
  assert.throws(() => session.changeParticipant({ type: 'select', controller: 'ai', characterId: bob.id }), {
    code: 'SESSION_BUSY',
  })
  await pending
  assert.equal(session.history()[1]?.speakerId, session.participants[0]?.id)
})

test('Profile reuse never publishes uncommitted card data or retains another session’s overrides', (t) => {
  const { store, alice } = setup(t)
  const a = store.start(1, { actors: [alice.id], muted: [] })
  const b = store.start(1, { actors: [alice.id], muted: [] })
  const read = (chat: typeof a) => store.participants.list(chat)[0]!
  const member = read(a)
  store.changeParticipant(a, 1, { type: 'edit', participantId: member.id, patch: { description: 'chat A' } })
  assert.equal(read(a).data.description, 'chat A')
  assert.equal(read(b).data.description, alice.description)
  assert.throws(
    () =>
      store.transaction(() => {
        store.characters.update(alice.id, { description: 'transient' })
        assert.equal(read(b).data.description, 'transient')
        throw Error('rollback')
      }),
    /rollback/,
  )
  assert.equal(read(b).data.description, alice.description)
  store.characters.update(alice.id, { description: 'committed' })
  assert.equal(read(a).data.description, 'chat A')
  assert.equal(read(b).data.description, 'committed')
})
