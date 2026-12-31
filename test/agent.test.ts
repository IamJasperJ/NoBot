import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { type TestContext, test } from 'node:test'
import { contentText, fauxAssistantMessage, fauxText, fauxThinking, fauxToolCall } from '@earendil-works/pi-ai'
import { ChatStore } from '../src/chats/store.ts'
import { ChatSession } from '../src/runtime/session.ts'
import { modelFixture } from './model-fixture.ts'
import { installFixture } from './tool-fixture.ts'

const installModel = modelFixture([{ id: 'demo' }])

// Mock only the model so the tests exercise real agent events, history, and tool calls.
function setup(t: TestContext) {
  const fake = installModel(t)
  const store = new ChatStore(new DatabaseSync(':memory:'))
  t.after(() => store.close())
  const session = new ChatSession(store)
  return { session, agent: session.agent, fake, store }
}

test('The agent streams replies, discards failed turns, and clears history on reset', async (t) => {
  const { session, agent, fake } = setup(t)
  const baseline = agent.state.messages.slice()
  const requests: string[][] = []
  const deltas: string[] = []
  agent.subscribe((event) => {
    if (event.type === 'message_update' && event.assistantMessageEvent.type === 'text_delta') {
      deltas.push(event.assistantMessageEvent.delta)
    }
  })
  fake.setResponses(
    ['你好', '', '再见'].map((text) => (context) => {
      const chat = context.messages.filter((message) => message.role !== 'system')
      requests.push(chat.map((message) => contentText(message.content)))
      return fauxAssistantMessage(text)
    }),
  )

  await session.ask('deepseek/demo', '第一问')
  assert.equal(deltas.join(''), '你好')
  await assert.rejects(session.ask('deepseek/demo', '空回复'), { code: 'EMPTY_MODEL_REPLY' })
  assert.equal(session.status?.outcome, 'failed')
  await session.ask('deepseek/demo', '第二问')
  assert.deepEqual(requests[2], ['第一问', '你好', '第二问'])
  assert.equal(agent.state.messages.length, baseline.length + 4)
  session.clear()
  assert.equal(session.status, undefined)
  assert.deepEqual(agent.state.messages, baseline)
})

test('Cancelling a turn discards its messages and allows another prompt', async (t) => {
  const { session, agent, fake } = setup(t)
  const baseline = agent.state.messages.slice()
  fake.setResponses([fauxAssistantMessage('成功')])
  const unsubscribe = agent.subscribe((event) => {
    if (event.type === 'turn_start') session.stop()
  })
  await assert.rejects(session.ask('deepseek/demo', '停止'), { code: 'GENERATION_CANCELLED' })
  assert.equal(session.status?.outcome, 'cancelled')
  assert.equal(fake.state.callCount, 0)
  assert.equal(agent.state.isStreaming, false)
  assert.deepEqual(agent.state.messages, baseline)
  unsubscribe()
  const reply = await session.ask('deepseek/demo', '继续')
  assert.equal(contentText(reply.content), '成功')
})

test('New and reset sessions declare no tools', async (t) => {
  const { session, agent, fake } = setup(t)
  assert.deepEqual(agent.state.tools, [])
  session.clear()
  fake.setResponses([
    (context) => {
      assert.ok(!context.messages.some((m) => m.role === 'system' && m.toolsAdded?.length))
      return fauxAssistantMessage('你好')
    },
  ])
  await session.ask('deepseek/demo', '你好')
  assert.deepEqual(session.preview('deepseek/demo', { type: 'follow' }).tools, [])
  assert.equal(session.status?.toolCalls, 0)
})

test('The agent runs an explicitly registered tool and returns its result to the model', async (t) => {
  const { session, fake } = setup(t)
  installFixture(session)
  fake.setResponses([
    fauxAssistantMessage(fauxToolCall('fixture', {}), { stopReason: 'toolUse' }),
    (context) => {
      const result = context.messages.at(-1)
      assert.equal(result?.role, 'toolResult')
      assert.equal(result.isError, false)
      return fauxAssistantMessage(contentText(result.content))
    },
  ])
  const reply = await session.ask('deepseek/demo', '调用测试工具')
  assert.equal(contentText(reply.content), 'fixture response')
  assert.equal(session.status?.toolCalls, 1)
})

test('Excessive tool calls roll back the turn and leave the session usable', async (t) => {
  const { session, agent, fake } = setup(t)
  installFixture(session)
  const baseline = agent.state.messages.slice()
  const repeat = () => fauxAssistantMessage(fauxToolCall('fixture', {}), { stopReason: 'toolUse' })
  fake.setResponses([repeat, repeat, repeat, fauxAssistantMessage('已恢复')])

  await assert.rejects(session.ask('deepseek/demo', '反复查询'), { code: 'TOOL_ROUND_LIMIT' })
  assert.equal(fake.state.callCount, 3)
  assert.equal(session.status?.outcome, 'limit')
  assert.deepEqual(agent.state.messages, baseline)
  const reply = await session.ask('deepseek/demo', '下一题')
  assert.equal(contentText(reply.content), '已恢复')
})

test('Sessions reject concurrent prompts and cancel independently', async (t) => {
  const { session, fake, store } = setup(t)
  const other = new ChatSession(store)
  fake.setResponses([fauxAssistantMessage('正常回复')])
  const first = session.ask('deepseek/demo', '问题一')
  const second = session.ask('deepseek/demo', '重复提问')
  assert.equal(session.busy, true)
  assert.throws(() => session.clear(), { code: 'SESSION_BUSY' })
  session.stop()
  await Promise.all([
    assert.rejects(first, { code: 'GENERATION_CANCELLED' }),
    assert.rejects(second, { code: 'SESSION_BUSY' }),
    other.ask('deepseek/demo', '另一个会话'),
  ])
  assert.equal(session.status?.outcome, 'cancelled')
  assert.equal(other.status?.outcome, 'completed')
  assert.equal(fake.state.callCount, 1)
})

function mockIdleClock(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  t.mock.method(performance, 'now', () => Date.now())
}

test('Active streams survive multiple idle windows even when text and thinking are buffered', async (t) => {
  const { session, agent, fake } = setup(t)
  mockIdleClock(t)
  installFixture(session)
  fake.setResponses([
    fauxAssistantMessage([fauxThinking('plan'), fauxToolCall('fixture', {})], { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxText('long '), fauxText('answer')]),
  ])
  agent.subscribe((event) => {
    if (event.type === 'message_update' && 'delta' in event.assistantMessageEvent) t.mock.timers.tick(45_000)
    if (event.type === 'tool_execution_start' || event.type === 'tool_execution_end') t.mock.timers.tick(45_000)
  })
  const result = await session.ask('deepseek/demo', 'Go')
  assert.equal(contentText(result.content).replaceAll('\n', ''), 'long answer')
  assert.ok(session.status!.elapsedMs > 180_000)
  assert.equal(session.status?.outcome, 'completed')
})

test('A stalled stream times out one minute after its last progress and discards the draft', async (t) => {
  const { session, agent, fake } = setup(t)
  mockIdleClock(t)
  const baseline = agent.state.messages.slice()
  fake.setResponses([fauxAssistantMessage('x')])
  agent.subscribe((event) => {
    if (event.type !== 'message_update') return
    if (event.assistantMessageEvent.type === 'text_start') t.mock.timers.tick(40_000)
    if (event.assistantMessageEvent.type !== 'text_delta') return
    t.mock.timers.tick(59_999)
    assert.equal(session.status?.outcome, undefined)
    t.mock.timers.tick(1)
  })
  await assert.rejects(session.ask('deepseek/demo', 'Go'), { code: 'GENERATION_TIMEOUT' })
  assert.equal(session.status?.elapsedMs, 100_000)
  assert.deepEqual(session.trace.snapshot().timeout, { phase: 'idle', seconds: 60 })
  assert.deepEqual(agent.state.messages, baseline)
})

test('Each tool round gets a new first-output deadline and a thinking delta starts the idle window', async (t) => {
  const { session, agent, fake } = setup(t)
  mockIdleClock(t)
  installFixture(session)
  fake.setResponses([
    fauxAssistantMessage(fauxToolCall('fixture', {}), { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxThinking('plan'), fauxText('never committed')]),
  ])
  agent.subscribe((event) => {
    if (event.type !== 'message_update') return
    const part = event.assistantMessageEvent
    if (part.type === 'thinking_start') t.mock.timers.tick(119_999)
    if (part.type === 'thinking_delta') {
      t.mock.timers.tick(59_999)
      assert.equal(session.status?.outcome, undefined)
      t.mock.timers.tick(1)
    }
  })
  await assert.rejects(session.ask('deepseek/demo', 'Go'), { code: 'GENERATION_TIMEOUT' })
  assert.equal(fake.state.callCount, 2)
  assert.deepEqual(session.trace.snapshot().timeout, { phase: 'idle', seconds: 60 })
  assert.equal(session.status?.elapsedMs, 179_999)
})

test('A timeout rolls back the turn and resets the timer for the next one', async (t) => {
  const { session, agent, fake } = setup(t)
  const baseline = agent.state.messages.slice()
  mockIdleClock(t)
  const unsubscribe = agent.subscribe((event) => {
    if (event.type === 'turn_start') t.mock.timers.tick(60_000)
  })
  await assert.rejects(session.ask('deepseek/demo', '超时'), { code: 'GENERATION_TIMEOUT' })
  assert.deepEqual(session.trace.snapshot().timeout, { phase: 'local', seconds: 60 })
  assert.equal(session.status?.outcome, 'timeout')
  assert.equal(session.busy, false)
  assert.deepEqual(agent.state.messages, baseline)

  unsubscribe()
  fake.setResponses([fauxAssistantMessage('正常')])
  await session.ask('deepseek/demo', '新问题')
  t.mock.timers.tick(60_000)
  assert.equal(session.status?.outcome, 'completed')
  assert.equal(session.status?.turns, 1)
})
