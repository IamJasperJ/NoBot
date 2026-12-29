import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { type TestContext, test } from 'node:test'
import type { PromptFilter, PromptStage } from '../shared/prompt-channel.ts'
import { ChatStore } from '../src/chats/store.ts'
import { importPreset } from '../src/prompt/import.ts'
import { ChatSession } from '../src/runtime/session.ts'
import { installFixture } from './tool-fixture.ts'

const model = 'compatible/test'
const ask = { type: 'ask' as const, text: 'Original' }
function setup(t: TestContext) {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  t.after(() => store.close())
  const guide = store.characters.create({ name: 'Guide', description: 'Private card', greeting: 'Earlier' })
  return { store, guide, roster: { actors: [guide.id], muted: [] } }
}

test('Raw chat, lore scan, macro view and assembled rows have independent stages', async (t) => {
  const { store, roster } = setup(t)
  const { preset } = importPreset({
    main_prompt: 'Read {{lastUserMessage}} and {{lastCharMessage}}',
    names_behavior: -1,
    extensions: {
      regex_scripts: [
        {
          scriptName: 'Normalize',
          placement: [1],
          promptOnly: true,
          findRegex: 'Original',
          replaceString: 'Normalized',
        },
      ],
    },
  })
  const profile = store.prompts.create(preset)
  const chat = store.start(1, roster, { promptPreset: profile.id }, 0)
  for (const active of [false, true]) {
    if (active) store.lore.add(1, [{ keys: ['Normalized'], content: 'Private entry', title: 'Private title' }], chat)
    const stages: PromptStage[] = []
    const promptFilter: PromptFilter = async (stage) => {
      stages.push(stage)
      if (stage.stage === 'context') {
        assert.equal(stage.text, 'Original')
        assert.equal(stage.activated.length, Number(active))
        return active ? { stage: 'context', user: 'Macro', assistant: 'View' } : { stage: 'context' }
      }
      assert.equal(stage.messages.at(-1)?.content, 'Normalized')
      return { stage: 'prompt', edits: [{ index: stage.messages.length - 1, text: 'Sent' }] }
    }
    const session = new ChatSession(store, chat, null, 'visible', { isMobile: false, promptFilter })
    const view = await session.previewAsync(model, ask)
    assert.deepEqual(
      stages.map((s) => s.stage),
      ['context', 'prompt'],
    )
    assert.doesNotMatch(JSON.stringify(stages), /Private/)
    assert.ok(view.messages.some((m) => m.content === (active ? 'Read Macro and View' : 'Read Original and Earlier')))
    assert.equal(
      view.messages.some((m) => m.content.includes('Private entry')),
      active,
    )
    assert.equal(view.messages.at(-1)?.content, 'Sent')
    assert.deepEqual(store.cursor(chat.id), chat)
  }
})

test('Removing rows after packing never pulls older history back into the same request', async (t) => {
  const { store, roster } = setup(t)
  const { preset } = importPreset({
    main_prompt: 'A',
    openai_max_context: 4096,
    openai_max_tokens: 512,
    names_behavior: -1,
  })
  const chat = store.start(
    1,
    roster,
    { promptPreset: store.prompts.create(preset).id },
    null,
    Array.from({ length: 179 }, (_, i) => ({
      role: i % 2 ? 'user' : 'assistant',
      text: `row-${i} ${'street '.repeat(30)}`,
      timestamp: i + 1,
    })),
  )
  const raw = await new ChatSession(store, chat, null, 'visible').previewAsync(model, ask)
  const indices = raw.messages.flatMap((m, index) => (m.role === 'user' && m.content.startsWith('row-') ? [index] : []))
  assert.ok(raw.coverage!.included < 179 && indices.length > 5)
  const promptFilter: PromptFilter = async (stage) => {
    if (stage.stage === 'context') return { stage: 'context' }
    assert.deepEqual(
      stage.messages.filter((m) => m.role !== 'system'),
      raw.messages.filter((m) => m.role !== 'system'),
    )
    return { stage: 'prompt', edits: indices.map((index) => ({ index, text: null })) }
  }
  const filtered = await new ChatSession(store, chat, null, 'visible', { isMobile: false, promptFilter }).previewAsync(
    model,
    ask,
  )
  assert.deepEqual(
    filtered.messages,
    raw.messages.filter((_, i) => !indices.includes(i)),
  )
  assert.equal(filtered.coverage?.removed, indices.length)
  assert.equal(filtered.coverage?.trimmed, raw.coverage?.trimmed)
  assert.ok(filtered.tokens < raw.tokens)
})

test('Combined depth edits are applied to every tool request, and private fields never reach the panel', async (t) => {
  const { store, roster } = setup(t)
  const ep = await store.catalog.endpoints.saveEndpoint({
    name: 'Test',
    baseUrl: 'http://127.0.0.1:1/v1',
    apiKey: 'sk-test-private',
    contextWindow: 8192,
    maxTokens: 1024,
    body: { seed: { key: 'private-seed' }, custom: 'private-field' },
  })
  const profile = store.prompts.create(
    importPreset({
      main_prompt: 'My card {{description}}',
      prompts: ['one', 'two'].map((identifier) => ({
        identifier,
        content: identifier,
        injection_position: 1,
        injection_depth: 0,
      })),
    }).preset,
  )
  const chat = store.start(1, roster, { promptPreset: profile.id }, 0)
  const requests: Record<string, unknown>[] = []
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    requests.push(JSON.parse(String(init.body)))
    const tool = requests.length === 1
    const delta = tool
      ? { tool_calls: [{ id: 'lookup', index: 0, type: 'function', function: { name: 'fixture', arguments: '{}' } }] }
      : { content: 'Done' }
    const data = {
      choices: [{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: tool ? 'tool_calls' : 'stop' }],
    }
    return new Response(`data: ${JSON.stringify(data)}\n\ndata: [DONE]\n\n`, {
      headers: { 'content-type': 'text/event-stream' },
    })
  })
  const seen: PromptStage[] = []
  const session = new ChatSession(store, chat, null, 'visible', {
    isMobile: false,
    promptFilter: async (stage) => {
      seen.push(stage)
      if (stage.stage === 'context') return { stage: 'context' }
      const index = stage.messages.findIndex((m) => m.content === 'one\ntwo')
      assert.notEqual(index, -1)
      return { stage: 'prompt', edits: [{ index, text: 'Rewritten' }] }
    },
  })
  installFixture(session)
  await session.ask(`${ep.id}/test`, ask.text)
  assert.equal(requests.length, 2)
  assert.deepEqual(
    seen.map((s) => s.stage),
    ['context', 'prompt'],
  )
  assert.doesNotMatch(JSON.stringify(seen), /private|fixture/i)
  for (const request of requests) assert.match(JSON.stringify(request.messages), /Rewritten/)
  assert.match(JSON.stringify(requests[1]!.messages), /fixture response/)
})

test('Empty sends have a user role, continuation separators only join the saved response', async (t) => {
  const { store, roster } = setup(t)
  const profile = store.prompts.create(
    importPreset({
      main_prompt: 'Hello',
      send_if_empty: 'Next',
      continue_prefill: true,
      continue_postfix: '\n',
      new_chat_prompt: '',
    }).preset,
  )
  const chat = store.start(1, roster, { promptPreset: profile.id }, 0)
  const session = new ChatSession(store, chat, null, 'visible')
  assert.deepEqual(session.preview(model, { type: 'follow' }).messages.at(-1), { role: 'user', content: 'Next' })
  assert.equal(session.preview(model, { type: 'continue' }).messages.at(-1)?.content, 'Earlier')
  await store.catalog.saveKey('compatible', { apiKey: 'fixture', baseUrl: 'http://127.0.0.1:1' })
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({
      choices: [{ index: 0, message: { role: 'assistant', content: 'Finish' }, finish_reason: 'stop' }],
    }),
  )
  await session.extend(model)
  assert.equal(store.timeline.page(session.currentChat!).at(-1)?.content, 'Earlier\nFinish')
})
