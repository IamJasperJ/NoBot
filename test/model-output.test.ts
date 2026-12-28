import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { type TestContext, test } from 'node:test'
import { fauxText, fauxThinking, fauxToolCall, fauxAssistantMessage as say } from '@earendil-works/pi-ai'
import { ChatStore } from '../src/chats/store.ts'
import { checkModelText, ReplyStream } from '../src/runtime/model-output.ts'
import { ChatSession } from '../src/runtime/session.ts'
import { modelFixture } from './model-fixture.ts'
import { installFixture } from './tool-fixture.ts'

const model = 'deepseek/output'
const makeModel = modelFixture([{ id: 'output' }])
const marker = '<tool_call>Not a valid tool call.</tool_call>'
function fixture(t: TestContext) {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  t.after(() => store.close())
  const fake = makeModel(t)
  const card = store.characters.create({ name: 'Guide', greeting: 'Original reply.' })
  const cursor = store.start(1, { actors: [card.id], muted: [] })
  const session = new ChatSession(store, cursor)
  return { store, session, cursor, fake }
}

test('Protocol envelopes are rejected independently of error wording, casing, payload and split point', () => {
  for (const token of [
    marker,
    '<tool_call>{"name":"lookup","arguments":{}}</tool_call>',
    '<tool_calls>\n<tool_call>secret',
    '<FUNCTION_CALL name="lookup">secret</FUNCTION_CALL>',
    '<｜DSML｜function_calls>secret',
    '<｜tool▁calls▁begin｜>secret',
    '<|tool_call_start|>secret',
    '</tool_call>',
  ]) {
    const text = `Opening. ${token} tail`
    assert.throws(() => checkModelText(text), { code: 'MODEL_TOOL_MARKUP' })
    for (let i = 0; i < text.length; i++) {
      const stream = new ReplyStream()
      const sent = stream.append(text.slice(0, i)) + stream.append(text.slice(i))
      assert.equal(sent, 'Opening. ')
    }
    const stream = new ReplyStream()
    assert.equal([...text].map((ch) => stream.append(ch)).join(''), 'Opening. ')
  }
})

test('Code, math, RP markup and ordinary tool discussions round trip exactly', () => {
  for (const text of [
    'Hello world',
    'a < b',
    '<think>notes</think><options>1</options>',
    '<tool_callback>story</tool_callback>',
    'Not a valid tool call.',
    'JSON: {"name":"lookup","arguments":{}}',
    `Example: \`${marker}\` done`,
    `\`\`\`xml\n${marker}\n\`\`\`\nNext line`,
    `~~~xml\n${marker}\n~~~`,
    '\\<tool_call\\>',
  ]) {
    assert.doesNotThrow(() => checkModelText(text))
    const stream = new ReplyStream()
    assert.equal([...text].map((ch) => stream.append(ch)).join('') + stream.finish([fauxText(text)]), text)
  }
})

test('A bad continuation never becomes history, a hook input or a tool action. A manual retry remains usable', async (t) => {
  const { store, session, cursor, fake } = fixture(t)
  const baseline = session.agent.state.messages.slice()
  const updates: string[] = []
  const commits: string[] = []
  session.onText((chunk) => updates.push(chunk))
  store.hooks.use('commit', ({ text }) => {
    commits.push(text)
  })
  fake.setResponses([say(marker), say(' Continued.')])
  await assert.rejects(session.extend(model), { code: 'MODEL_TOOL_MARKUP' })
  assert.equal(fake.state.callCount, 1)
  assert.equal(session.status?.toolCalls, 0)
  assert.equal(session.status?.outcome, 'failed')
  assert.deepEqual(updates, [])
  assert.deepEqual(commits, [])
  assert.deepEqual(session.agent.state.messages, baseline)
  assert.deepEqual(store.cursor(cursor.id, 1), cursor)
  assert.equal(store.timeline.page(cursor).at(-1)?.content, 'Original reply.')
  await session.extend(model)
  assert.equal(fake.state.callCount, 2)
  assert.deepEqual(commits, [' Continued.'])
  assert.equal(store.timeline.page(session.currentChat!).at(-1)?.content, 'Original reply. Continued.')
})

for (const [label, code, message] of [
  [
    'unknown tool',
    'MODEL_UNKNOWN_TOOL',
    say([fauxToolCall('fixture', {}), fauxToolCall('missing', {})], { stopReason: 'toolUse' }),
  ],
  [
    'duplicate id',
    'MODEL_INVALID_TOOL_CALL',
    say([fauxToolCall('fixture', {}, { id: 'same' }), fauxToolCall('fixture', {}, { id: 'same' })], {
      stopReason: 'toolUse',
    }),
  ],
  [
    'invalid arguments',
    'MODEL_INVALID_TOOL_CALL',
    say([fauxToolCall('fixture', {}), fauxToolCall('fixture', { extra: 'secret' })], { stopReason: 'toolUse' }),
  ],
  [
    'malformed JSON',
    'MODEL_INVALID_TOOL_CALL',
    say({ ...fauxToolCall('fixture', {}), argumentsError: 'bad private input' }, { stopReason: 'toolUse' }),
  ],
  ['empty batch', 'MODEL_INVALID_TOOL_CALL', say('partial', { stopReason: 'toolUse' })],
  ['truncation', 'MODEL_TRUNCATED_TOOL_CALL', say(fauxToolCall('fixture', {}), { stopReason: 'length' })],
  [
    'mixed raw and structured tool requests',
    'MODEL_TOOL_MARKUP',
    say([fauxText(marker), fauxToolCall('fixture', {})], { stopReason: 'toolUse' }),
  ],
] as const) {
  test(`Refuse the whole tool batch before execution for ${label}`, async (t) => {
    const { store, session, cursor, fake } = fixture(t)
    installFixture(session)
    const execute = t.mock.method(session.agent.state.tools[0]!, 'execute')
    fake.setResponses([message, say('Clean')])
    await assert.rejects(session.ask(model, 'Hello'), { code })
    assert.equal(execute.mock.callCount(), 0)
    assert.equal(session.status?.toolCalls, 0)
    assert.equal(fake.state.callCount, 1)
    assert.deepEqual(store.cursor(cursor.id, 1), cursor)
    assert.equal(session.trace.snapshot().stage, 'response')
    await session.ask(model, 'Try again')
    assert.equal(fake.state.callCount, 2)
    assert.equal(store.timeline.page(session.currentChat!).at(-1)?.content, 'Clean')
  })
}

test('Normal multi-call replies run in order; reasoning is not a visible protocol leak', async (t) => {
  const { session, fake } = fixture(t)
  installFixture(session)
  const execute = t.mock.method(session.agent.state.tools[0]!, 'execute')
  fake.setResponses([
    say([fauxToolCall('fixture', {}, { id: 'one' }), fauxToolCall('fixture', {}, { id: 'two' })], {
      stopReason: 'toolUse',
    }),
    say([fauxThinking(marker), fauxText('Done')]),
  ])
  await session.ask(model, 'go')
  assert.equal(execute.mock.callCount(), 2)
  assert.equal(fake.state.callCount, 2)
  assert.equal(session.status?.outcome, 'completed')
})

test('A protocol frame may span distinct text blocks and hidden reasoning. Quoted code still streams exactly once', async (t) => {
  const { session, fake } = fixture(t)
  const visible: string[] = []
  session.onText((text) => visible.push(text))
  const code = ['Example: ', '`<tool_', 'call>demo</tool_call>`', ' is code.']
  fake.setResponses([
    say([fauxText('Intro '), fauxText('<to'), fauxThinking('private'), fauxText('ol_call>hidden')]),
    say(code.map(fauxText)),
  ])
  await assert.rejects(session.extend(model), { code: 'MODEL_TOOL_MARKUP' })
  assert.equal(visible.join(''), 'Intro ')
  visible.length = 0
  await session.extend(model)
  assert.equal(visible.join(''), code.join(''))
})
