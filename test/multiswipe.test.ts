import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { type TestContext, test } from 'node:test'
import { ChatStore } from '../src/chats/store.ts'
import { ChatSession } from '../src/runtime/session.ts'

const model = 'compatible/test'
const headers = { 'content-type': 'text/event-stream' }
const choice = (index: number, content: string, finish_reason: string | null = null) => ({
  index,
  delta: { content },
  finish_reason,
})
const frame = (...choices: unknown[]) => `data: ${JSON.stringify({ choices })}\r\n\r\n`

async function setup(t: TestContext) {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  t.after(() => store.close())
  await store.catalog.saveKey('compatible', { apiKey: 'test-key', baseUrl: 'http://127.0.0.1:1/v1' })
  const preset = store.prompts.create({ ...store.prompts.get('tavern').preset, completion: { n: 2, stream: true } })
  const chat = store.start(1, { actors: [], muted: [] }, { model, promptPreset: preset.id })
  return { store, chat, session: new ChatSession(store, chat) }
}

test('Only the selected candidate streams while siblings and shared usage commit together', {
  timeout: 15000,
}, async (t) => {
  const { store, chat, session } = await setup(t)
  const first = Promise.withResolvers<void>()
  const text: string[] = []
  session.onText((part) => {
    text.push(part)
    first.resolve()
  })
  async function* chunks() {
    const start = `: keepalive\r\n\r\n${frame(choice(1, '世界'), choice(0, '早上'))}`
    for (const byte of Buffer.from(start)) yield Uint8Array.of(byte)
    await first.promise
    assert.deepEqual(store.cursor(chat.id), chat)
    yield Buffer.from(frame(choice(0, '好', 'stop')))
    yield Buffer.from(frame(choice(1, '！', 'length')))
    const usage = { prompt_tokens: 6, completion_tokens: 12, total_tokens: 18 }
    yield Buffer.from(`data: ${JSON.stringify({ choices: [], usage })}\n\ndata: [DONE]\n\n`)
  }
  const calls: unknown[] = []
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    calls.push(JSON.parse(String(init.body)))
    const source = chunks()
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const chunk = await source.next()
        if (chunk.done) controller.close()
        else controller.enqueue(chunk.value)
      },
    })
    return new Response(body, { headers })
  })
  const preview = session.preview(model, { type: 'ask', text: 'Hello' })
  assert.partialDeepStrictEqual(preview.requestParams!, { n: 2, stream: true })
  const result = await session.ask(model, 'Hello')
  assert.equal(calls.length, 1)
  assert.partialDeepStrictEqual(calls[0], { n: 2, stream: true })
  assert.equal(result.usage.output, 12)
  assert.deepEqual(text, ['早上', '好'])
  const saved = session.currentChat!
  assert.deepEqual(
    store.alternatives(saved, saved.leaf!).map((item) => item.preview),
    ['早上好', '世界！'],
  )
  assert.equal(session.trace.snapshot().received?.textChars, 3)
})

test('Incomplete or malformed sibling choices cannot publish a partial turn', async (t) => {
  const { session, store, chat } = await setup(t)
  const primary = frame(choice(0, 'Main', 'stop'))
  const second = choice(1, 'Other', 'stop')
  for (const [wire, code] of [
    [frame(choice(1, 'unfinished')), 'MODEL_STREAM_INTERRUPTED'],
    [frame(second, second), 'INVALID_COMPLETION'],
    [frame(choice(2, 'excess', 'stop')), 'INVALID_COMPLETION'],
    [frame(choice(1, '', 'content_filter')), 'MODEL_CONTENT_FILTERED'],
    [frame(choice(1, '<tool_call>fake', 'stop')), 'MODEL_TOOL_MARKUP'],
    [frame({ ...second, delta: { tool_calls: [{}] } }), 'INVALID_COMPLETION'],
    [frame(choice(1, 'x'.repeat(80001), 'stop')), 'INVALID_COMPLETION'],
    ['data: {broken\n\n', 'INVALID_COMPLETION'],
  ] as const) {
    const mock = t.mock.method(
      globalThis,
      'fetch',
      async () => new Response(`${primary}${wire}data: [DONE]\n\n`, { headers }),
    )
    await assert.rejects(session.ask(model, 'Hello'), { code })
    assert.equal(mock.mock.callCount(), 1)
    mock.mock.restore()
    assert.deepEqual(store.cursor(chat.id), chat)
  }
})
