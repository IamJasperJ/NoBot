import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { type TestContext, test } from 'node:test'
import { contentText } from '@earendil-works/pi-ai'
import { ChatStore } from '../src/chats/store.ts'
import { ChatSession } from '../src/runtime/session.ts'
import { installFixture } from './tool-fixture.ts'

const model = 'openai/gpt-5.4-mini'
async function setup(t: TestContext) {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  t.after(() => store.close())
  await store.catalog.saveKey('openai', { apiKey: 'test-key', baseUrl: 'http://127.0.0.1:1/v1' })
  const actor = store.characters.create({ name: 'Guide' })
  const chat = store.start(1, { actors: [actor.id], muted: [] }, {})
  return { store, chat, session: new ChatSession(store, chat) }
}
function event(type: string, fields: object) {
  return `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`
}
const headers = { 'content-type': 'text/event-stream' }
const created = event('response.created', { response: { id: 'resp_1', status: 'in_progress' } })
test('Responses streams preserve image input, tool output, final text and usage', async (t) => {
  const { store, session } = await setup(t)
  installFixture(session)
  const photo = store.images.add(
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    ),
  )
  const calls: string[] = []
  t.mock.method(globalThis, 'fetch', async (url: unknown, init: RequestInit) => {
    assert.match(String(url), /\/responses$/)
    calls.push(String(init.body))
    const call = calls.length === 1
    const item = call
      ? { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'fixture', arguments: '{}' }
      : {
          type: 'message',
          id: 'msg_1',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'Ready', annotations: [] }],
        }
    const frame = { output_index: 0, item_id: item.id }
    const usage = { input_tokens: 10, output_tokens: 3, total_tokens: 13 }
    return new Response(
      created +
        event('response.output_item.added', {
          ...frame,
          item: call ? { ...item, arguments: '' } : { ...item, content: [] },
        }) +
        (call
          ? event('response.function_call_arguments.delta', { ...frame, delta: '{}' })
          : event('response.output_text.delta', { ...frame, content_index: 0, delta: 'Ready' })) +
        event('response.output_item.done', { ...frame, item }) +
        event('response.completed', { response: { id: 'resp_1', status: 'completed', output: [item], usage } }),
      { headers },
    )
  })
  const reply = await session.ask(model, 'Look', undefined, [photo])
  assert.equal(contentText(reply.content), 'Ready')
  assert.equal(reply.usage.totalTokens, 13)
  assert.equal(calls.length, 2)
  assert.match(calls[0]!, /input_image/)
  assert.match(calls[1]!, /function_call_output/)
  assert.match(calls[1]!, /fixture response/)
  assert.equal(store.timeline.page(session.currentChat!).length, 2)
})
test('Stopping an open Responses stream aborts the transport and discards the pending turn', {
  timeout: 10000,
}, async (t) => {
  const { store, session, chat } = await setup(t)
  const started = Promise.withResolvers<void>()
  let aborted = false
  t.mock.method(
    globalThis,
    'fetch',
    async (_url: unknown, init: RequestInit) =>
      new Response(
        new ReadableStream({
          start(controller) {
            init.signal!.addEventListener(
              'abort',
              () => {
                aborted = true
                controller.error(init.signal!.reason)
              },
              { once: true },
            )
            controller.enqueue(new TextEncoder().encode(created))
            started.resolve()
          },
        }),
        { headers },
      ),
  )
  const pending = session.ask(model, 'Hello')
  await Promise.race([started.promise, pending])
  session.stop()
  await assert.rejects(pending, { code: 'GENERATION_CANCELLED' })
  assert.equal(aborted, true)
  assert.deepEqual(store.cursor(chat.id, 1), chat)
})
