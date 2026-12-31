import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { localReply } from '../src/chats/message.ts'
import { ChatStore } from '../src/chats/store.ts'
import { importPreset } from '../src/prompt/import.ts'
import { prepareLayout } from '../src/prompt/layout.ts'
import { applyControls, modelCompatibility } from '../src/providers/compatibility.ts'
import { resolveModel, saveKey } from '../src/providers/models.ts'
import { promptPolicy } from '../src/providers/prompt.ts'
import { ChatSession } from '../src/runtime/session.ts'

const ask = { type: 'ask' as const, text: 'Next' }

test('A versioned Claude or Gemini route adapts a trailing preset block even with prefill disabled', async (t) => {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  t.after(() => store.close())
  const { preset } = importPreset({
    temperature: 1.3,
    top_p: 1,
    frequency_penalty: 0,
    presence_penalty: 0,
    reasoning_effort: 'none',
    prompts: [{ identifier: 'last', name: 'Ending', content: 'last line', role: 'assistant' }],
    prompt_order: [{ order: [{ identifier: 'chatHistory' }, { identifier: 'last' }] }],
  })
  const p = store.prompts.create(preset)
  const actor = store.characters.create({ name: 'Rae' })
  const chat = store.start(1, { actors: [actor.id], muted: [] }, { promptPreset: p.id }, null, [
    { role: 'user', text: 'Question', timestamp: 1 },
    { role: 'assistant', text: 'Answer', timestamp: 2 },
  ])
  const original = store.timeline.page(chat)
  const session = new ChatSession(store, chat, null, 'visible')
  for (const name of [
    'compatible/claude-sonnet-5-6',
    'compatible/anthropic/claude-opus-4.7:online',
    'compatible/google/gemini-helium',
    'compatible/gemini-3.8-flash-preview',
    'google/gemini-helium',
    'anthropic/claude-sonnet-5-6',
  ]) {
    for (const operation of [
      ask,
      { type: 'retry' as const, id: chat.leaf!, mode: 'swipe' as const },
      { type: 'follow' as const },
    ]) {
      const view = await session.previewAsync(name, operation)
      assert.equal(view.messages.at(-1)?.role, 'user', name)
      assert.equal(view.messages.at(-1)?.content, 'last line', name)
      if (operation.type === 'ask') assert.equal(view.messages.find((m) => m.content === 'Answer')?.role, 'assistant')
      assert.ok(view.adjustments?.some((x) => x.field === 'lastRole'))
      assert.equal(view.requestParams?.temperature, undefined)
      assert.equal(view.requestParams?.top_p, undefined)
      assert.deepEqual(session.preview(name, operation).messages, view.messages)
    }
  }
  for (const name of [
    'compatible/demo',
    'compatible/custom-claude-sonnet-5-6',
    'compatible/claude-3-5-sonnet',
    'compatible/gemini-3.5-flash',
  ]) {
    const view = session.preview(name, ask)
    assert.equal(view.messages.at(-1)?.role, 'assistant')
    assert.equal(view.requestParams?.temperature, 1.3)
    assert.equal(view.requestParams?.top_p, 1)
  }
  assert.deepEqual(store.timeline.page(chat), original)
  assert.deepEqual(store.prompts.get(p.id), p)
})

test('Continuation, ordinary and impersonation prefills use the last role policy without inventing a player turn', (t) => {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  t.after(() => store.close())
  const { preset } = store.prompts.get('tavern')
  preset.completion = { prefill: 'Reply', impersonationPrefill: 'Draft', continuePrefill: true, continuePostfix: '\n' }
  const p = store.prompts.create(preset)
  const actor = store.characters.create({ name: 'Rae' })
  const chat = store.start(1, { actors: [actor.id], muted: [] }, { promptPreset: p.id }, null, [
    { role: 'user', text: 'Question', timestamp: 1 },
    { role: 'assistant', text: 'Original', timestamp: 2 },
  ])
  const session = new ChatSession(store, chat)
  for (const [operation, text] of [
    [ask, 'Reply'],
    [{ type: 'impersonate' }, 'Draft'],
    [{ type: 'continue' }, 'Original'],
  ] as const) {
    const view = session.preview('compatible/claude-sonnet-5-6', operation)
    const unchanged = session.preview('compatible/demo', operation)
    assert.equal(view.messages.at(-1)?.role, 'user')
    assert.equal(unchanged.messages.at(-1)?.role, 'assistant')
    assert.equal(view.messages.at(-1)?.content, text)
    assert.equal(view.messages.length, unchanged.messages.length)
    assert.equal(view.coverage?.included, unchanged.coverage?.included)
    assert.equal(view.placements.at(-1)?.requested, 'assistant')
    assert.equal(view.placements.at(-1)?.role, 'user')
  }
  assert.equal(store.timeline.page(chat).at(-1)?.content, 'Original')
})

test('Strict post-processing merges adjacent user turns after conversion and preserves subsequent tool exchanges', (t) => {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  t.after(() => store.close())
  const { preset } = store.prompts.get('tavern')
  const policy = {
    ...promptPolicy(resolveModel('compatible/claude-sonnet-5-6'), false, preset),
    format: { mode: 'strict_tools' as const, user: 'You', assistant: 'Ada', members: ['Ada'] },
  }
  const history = [{ role: 'user' as const, content: 'Question', timestamp: 0 }, localReply('Prefix')]
  const pending = [
    {
      ...localReply(''),
      stopReason: 'toolUse' as const,
      content: [{ type: 'toolCall' as const, id: 'test', name: 'clock', arguments: {} }],
    },
    {
      role: 'toolResult' as const,
      content: [{ type: 'text' as const, text: 'hour' }],
      timestamp: 0,
      toolCallId: 'test',
      toolName: 'clock',
      isError: false,
    },
  ]
  const pack = prepareLayout(
    { role: 'system', content: '', timestamp: 0 },
    history,
    [],
    {
      available: 1024,
      margin: 3,
      window: 1155,
      output: 128,
      midSystem: true,
      windowSource: 'preset',
      outputSource: 'preset',
      requestedOutput: 128,
      requestedWindow: 1155,
    },
    undefined,
    policy,
  )
  const { messages } = pack(pending)
  assert.deepEqual(
    messages.map((m) => m.role),
    ['user', 'assistant', 'toolResult'],
  )
  assert.equal(messages[0]?.content, 'Question\n\nPrefix')
  assert.deepEqual(messages.slice(-2), pending)
  assert.equal(history[1]?.role, 'assistant')
})

test('Sampling boundaries, effort aliases and explicit opt-outs do not change unknown connections', () => {
  const limited = modelCompatibility('anthropic/claude-sonnet-4-6')
  assert.deepEqual(applyControls({ temperature: 1.3, top_p: 1 }, limited), { temperature: 1 })
  assert.deepEqual(applyControls({ temperature: 0.8, top_p: 0 }, limited), { top_p: 0 })
  assert.deepEqual(applyControls({ temperature: 0, top_p: 1 }, limited), { temperature: 0 })
  const known = modelCompatibility('gemini-helium')
  assert.deepEqual(applyControls({ reasoning_effort: 'max', temperature: 1, top_k: 22, stop: ['X'] }, known), {
    reasoning_effort: 'xhigh',
    stop: ['X'],
  })
  assert.deepEqual(applyControls({ reasoning_effort: 'none' }, known), {})
  const alias = modelCompatibility('alias', { manual: { efforts: ['none', 'low', 'high', 'max'] } })
  assert.deepEqual(applyControls({ reasoning_effort: 'medium' }, alias), { reasoning_effort: 'low' })
  assert.deepEqual(applyControls({ reasoning_effort: 'none' }, alias), { reasoning_effort: 'none' })
  const off = modelCompatibility('alias', { manual: { efforts: [] } })
  assert.deepEqual(applyControls({ include_reasoning: true, reasoning_effort: 'high' }, off), {})
  assert.deepEqual(applyControls({ temperature: 1.5, reasoning_effort: 'none' }, modelCompatibility('custom')), {
    temperature: 1.5,
    reasoning_effort: 'none',
  })
})

test('Native adapters keep per-message effort metadata separate from the final user turn', async (t) => {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  t.after(() => store.close())
  const { preset } = store.prompts.get('tavern')
  const stops = ['one', 'x'.repeat(17), 'three', 'four', 'five', 'six']
  const prompt = store.prompts.create({
    ...preset,
    generation: { temperature: 1.3, topP: 1, stop: stops },
    completion: { prefill: 'Tail', reasoningEffort: 'none' },
  })
  const chat = store.start(1, { actors: [], muted: [] }, { promptPreset: prompt.id })
  const sent: Record<string, unknown>[] = []
  const fetch = t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)))
    return Response.json(
      { error: { type: 'invalid_request_error', message: 'Synthetic provider rejection' } },
      { status: 400 },
    )
  })
  for (const [provider, id] of [
    ['anthropic', 'claude-sonnet-5-6'],
    ['google', 'gemini-helium'],
  ] as const) {
    await saveKey(provider, { apiKey: 'test-key', baseUrl: 'http://127.0.0.1:1' })
    const session = new ChatSession(store, chat, null, 'visible')
    const name = `${provider}/${id}`
    const before = fetch.mock.callCount()
    await assert.rejects(session.ask(name, 'Hello'), { code: 'MODEL_REQUEST_FAILED' })
    assert.equal(fetch.mock.callCount(), before + 1)
    const body = sent.at(-1)!
    const rows = (body.messages ?? body.contents) as {
      role: string
      content?: { text: string }[]
      parts?: { text: string }[]
      output_config?: { effort: string }
    }[]
    const last = rows.findLast((row) => row.role !== 'system')!
    assert.equal(last.role, 'user')
    assert.equal((last.parts ?? last.content)?.at(-1)?.text, 'Tail')
    const controls = (body.generationConfig ?? body) as Record<string, unknown>
    const expected = provider === 'anthropic' ? stops : ['one', 'three', 'four', 'five']
    assert.deepEqual(controls[provider === 'anthropic' ? 'stop_sequences' : 'stopSequences'], expected)
    assert.equal(controls.stop, undefined)
    const preview = session.preview(name, ask)
    assert.deepEqual(preview.stopUsage, { local: stops.length, sent: expected.length })
    assert.ok(preview.sent.controls.includes('stop'))
    assert.equal(controls.temperature, undefined)
    assert.equal(controls.topP ?? controls.top_p, undefined)
    if (provider === 'anthropic') {
      const view = session.preview(name, ask)
      assert.ok(
        view.adjustments?.some(
          (m) => m.field === 'reasoning_effort' && m.from === 'none' && m.to === rows.at(-1)?.output_config?.effort,
        ),
      )
    }
  }
  assert.deepEqual(store.cursor(chat.id), chat)
})

test('A thinking-only restriction changes the last role for Claude 4.5 but not for a disabled effort', async (t) => {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  t.after(() => store.close())
  const chat = store.start(1, { actors: [], muted: [] })
  const session = new ChatSession(store, chat)
  for (const model of ['anthropic/claude-opus-4-5', 'anthropic/claude-haiku-4-5', 'compatible/claude-opus-4.5']) {
    for (const effort of ['none', 'high'] as const) {
      const { preset } = store.prompts.get('tavern')
      preset.completion = { prefill: 'tail', reasoningEffort: effort }
      const view = await session.previewAsync(model, ask, undefined, preset)
      assert.equal(view.messages.at(-1)?.role, effort === 'none' ? 'assistant' : 'user')
    }
  }
})

test('Output field selection is exclusive, model-aware and reflected in the budget before packing', async (t) => {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  t.after(() => store.close())
  const chat = store.start(1, { actors: [], muted: [] })
  const session = new ChatSession(store, chat)
  const { preset } = store.prompts.get('tavern')
  preset.generation = { maxTokens: 50000, contextWindow: 128000, temperature: 1.2, topP: 0.8, stop: ['x'] }
  for (const stream of [true, false]) {
    preset.completion = { stream, reasoningEffort: 'high' }
    for (const id of ['openai/o3-mini', 'o1', 'o4-mini', 'gpt-5', 'gpt-5.3-chat-latest', 'openai/gpt-6-astra']) {
      const params = (await session.previewAsync(`compatible/${id}`, ask, undefined, preset)).requestParams!
      assert.equal(params.max_completion_tokens, 50000)
      assert.equal(params.max_tokens, undefined)
      assert.equal(params.temperature, undefined)
      assert.equal(params.stop, undefined)
    }
    for (const id of ['gemini-4-carbon', 'google/gemini-4-argon-preview']) {
      const view = await session.previewAsync(`compatible/${id}`, ask, undefined, preset)
      assert.equal(view.budget.output, stream ? 50000 : 32768)
      assert.equal(view.requestParams?.max_tokens, view.budget.output)
      assert.equal(view.budget.output + view.budget.available + view.budget.margin, 128000)
    }
    const other = await session.previewAsync('compatible/router/my-gpt-5', ask, undefined, preset)
    assert.equal(other.requestParams?.max_tokens, 50000)
    assert.equal(other.requestParams?.temperature, 1.2)
    assert.equal(other.requestParams?.max_completion_tokens, undefined)
  }
})

test('DeepSeek uses beta only on the official endpoint for an intended prefix and keeps tool replay separate', async (t) => {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  t.after(() => store.close())
  const calls: { path: string; body: Record<string, any> }[] = []
  const tool = { index: 0, id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{}' } }
  const model = 'deepseek/deepseek-flash'
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body))
    calls.push({ path: String(url), body })
    const requestTool = body.tools?.length && body.messages.at(-1).role !== 'tool'
    const value = {
      role: 'assistant',
      ...(requestTool ? { tool_calls: [tool], reasoning_content: 'private-replay' } : { content: 'OK' }),
    }
    const data = {
      id: 'ok',
      created: 1,
      model: body.model,
      choices: [
        { index: 0, [body.stream ? 'delta' : 'message']: value, finish_reason: requestTool ? 'tool_calls' : 'stop' },
      ],
    }
    return body.stream
      ? new Response(`data: ${JSON.stringify(data)}\n\ndata: [DONE]\n\n`, {
          headers: { 'content-type': 'text/event-stream' },
        })
      : Response.json(data)
  })
  for (const stream of [true, false]) {
    await saveKey('deepseek', { apiKey: 'test-key' })
    const { preset } = store.prompts.get('tavern')
    const p = store.prompts.create({
      ...preset,
      completion: { prefill: 'prefix text', continuePrefill: true, stream, reasoningEffort: 'high' },
    })
    const chat = store.start(1, { actors: [], muted: [] }, { promptPreset: p.id })
    const session = new ChatSession(store, chat, null, 'visible')
    const preview = session.preview(model, ask)
    await session.ask(model, ask.text)
    const { path, body } = calls.at(-1)!
    assert.equal(path, 'https://api.deepseek.com/beta/chat/completions')
    assert.equal(body.messages.at(-1).prefix, true)
    assert.deepEqual(body.thinking, { type: 'enabled' })
    assert.equal(body.reasoning_effort, 'high')
    assert.equal(body.include_reasoning, undefined)
    assert.equal(body.stream, stream)
    assert.deepEqual(body.messages, preview.messages)
    assert.deepEqual(session.trace.snapshot().sent, preview.sent)
    assert.equal(session.trace.snapshot().received?.format, stream ? 'sse' : 'json')
    await session.extend(model)
    assert.equal(calls.at(-1)!.body.messages.at(-1).prefix, true)
    assert.equal(calls.at(-1)!.body.messages.at(-1).content, 'OK')
    await saveKey('deepseek', { apiKey: 'test-key', baseUrl: 'https://custom.invalid/keep/v1' })
    await session.ask(model, ask.text)
    assert.equal(calls.at(-1)!.path, 'https://custom.invalid/keep/v1/chat/completions')
    const alias = await store.catalog.endpoints.saveEndpoint({
      name: `Proxy ${stream}`,
      baseUrl: 'https://proxy.invalid/keep',
      auth: 'none',
      contextWindow: 65536,
      maxTokens: 8192,
    })
    const id = `${alias.id}/deepseek/deepseek-v4.1-flash-1017`
    await session.ask(id, ask.text)
    assert.equal(calls.at(-1)!.path, 'https://proxy.invalid/keep/chat/completions')
    assert.equal(calls.at(-1)!.body.messages.at(-1).prefix, undefined)
    assert.equal(calls.at(-1)!.body.thinking, undefined)
  }
  const { preset } = store.prompts.get('tavern')
  await saveKey('deepseek', { apiKey: 'test-key' })
  let ran = 0
  store.hooks.registerTool({
    name: 'lookup',
    description: 'A test lookup',
    parameters: { type: 'object', properties: {}, required: [] },
    execute() {
      ran++
      return 'ok'
    },
  })
  const p = store.prompts.create({ ...preset, completion: { prefill: 'prefix text', reasoningEffort: 'high' } })
  const chat = store.start(1, { actors: [], muted: [] }, { promptPreset: p.id })
  const session = new ChatSession(store, chat, null, 'visible')
  const n = calls.length
  await session.ask(model, ask.text)
  assert.equal(calls.length, n + 2)
  assert.equal(ran, 1)
  for (const { path, body } of calls.slice(n)) {
    assert.equal(path, 'https://api.deepseek.com/chat/completions')
    assert.ok(body.messages.every((row: object) => !('prefix' in row)))
    assert.equal(body.tools[0].function.parameters.required, undefined)
  }
  assert.equal(calls.at(-1)!.body.messages.at(-1).role, 'tool')
  assert.equal(calls.at(-1)!.body.messages.at(-2).reasoning_content, 'private-replay')
  const cursor = session.currentChat!
  const reports = store.reports(cursor, cursor.leaf!)
  assert.equal(reports.length, 2)
  assert.equal(reports[0]?.received?.thinkingDeltas, 1)
  assert.equal(reports[1]?.received?.thinkingDeltas, 0)
  assert.doesNotMatch(JSON.stringify(reports), /private-replay/)
})
