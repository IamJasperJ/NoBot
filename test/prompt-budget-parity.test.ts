import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { localReply } from '../src/chats/message.ts'
import { ChatStore } from '../src/chats/store.ts'
import { messageCost, prefetchMessages } from '../src/prompt/budget.ts'
import { completionCounter } from '../src/prompt/encoding.ts'
import { importPreset } from '../src/prompt/import.ts'
import { TokenMeter } from '../src/prompt/token-counter.ts'
import { encoderFor } from '../src/prompt/tokenize.ts'
import { finish } from '../src/prompt/work.ts'
import { ChatSession } from '../src/runtime/session.ts'

test('Chat Completions counts the serialized assistant string once regardless of text block boundaries', () => {
  for (const model of ['test', 'gpt-4o']) {
    const encoder = completionCounter(model)
    const meter = new TokenMeter(encoder, true)
    const tokens = (text: string) => encoderFor(encoder.encoding).encode_ordinary(text).length
    const answer = localReply('Hello')
    const split = localReply('Hel')
    split.content.push({ type: 'text', text: ' ' }, { type: 'text', text: 'lo' })
    finish(prefetchMessages([split], meter))
    const named = { ...split, name: 'Ada' }
    const contentCost = 3 + tokens('assistant') + tokens('Hello') + 3 - 2
    assert.equal(messageCost(answer, meter), contentCost)
    assert.equal(messageCost(split, meter), contentCost)
    assert.equal(messageCost(named, meter), contentCost + 1 + tokens('Ada'))
    assert.equal(messageCost({ role: 'user', content: 'Hello', timestamp: 1 }, meter), contentCost)
  }
  const native = new TokenMeter((text) => text.length)
  assert.equal(messageCost(localReply('Hello'), native), 8 + 5 + 2)
})

test('A 4096-token compatible window selects the same suffix as the reference chat request', async (t) => {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  t.after(() => store.close())
  const prompts = [
    {
      identifier: 'main',
      role: 'system',
      content:
        'TRACE_LU=[{{lastUserMessage}}] TRACE_LM=[{{lastMessage}}] TRACE_LC=[{{lastCharMessage}}] TRACE_ID=[{{lastMessageId}}] TRACE_FIRST=[{{firstIncludedMessageId}}]',
    },
    { identifier: 'chatHistory', marker: true },
    { identifier: 'post', role: 'user', content: 'USER_POST_ZX42_END' },
    { identifier: 'tail', role: 'assistant', content: 'ASSISTANT_POST_ZX42_END' },
  ]
  const { preset } = importPreset({
    openai_max_context: 4096,
    openai_max_tokens: 512,
    names_behavior: -1,
    new_chat_prompt: '',
    prompts,
    prompt_order: [{ character_id: 100001, order: prompts.map(({ identifier }) => ({ identifier, enabled: true })) }],
  })
  const selected = store.prompts.create(preset)
  const actor = store.characters.create({ name: 'Guide' })
  const history = Array.from({ length: 179 }, (_, i) => ({
    role: i % 2 ? ('user' as const) : ('assistant' as const),
    text:
      (i % 2 ? `NODE_U_${i}_END` : `<content>NODE_A_${i}_END</content>`) +
      ' The rainy street was quiet at night, under the stars.',
    timestamp: i + 1,
  }))
  const chat = store.start(1, { actors: [actor.id], muted: [] }, { promptPreset: selected.id }, null, history)
  const session = new ChatSession(store, chat, null, 'visible')
  const ask = { type: 'ask' as const, text: 'CURRENT_USER_ZX42_END' }
  const response = await session.previewAsync('compatible/test', ask)
  // SillyTavern 1.20.2 custom source, unknown model ID (cl100k_base).
  assert.equal(response.encoding, 'cl100k_base')
  assert.equal(response.tokens, 3575)
  assert.equal(response.messages.length, 143)
  assert.equal(response.coverage?.included, 139)
  assert.deepEqual(
    response.messages.slice(1, -3),
    history.slice(40).map(({ role, text }) => ({ role, content: text })),
  )
  assert.deepEqual(session.preview('compatible/test', ask).messages, response.messages)
})
