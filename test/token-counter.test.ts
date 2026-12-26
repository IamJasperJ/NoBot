import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type Message,
  type SystemMessage,
} from '@earendil-works/pi-ai'
import { localReply } from '../src/chats/message.ts'
import { ChatStore } from '../src/chats/store.ts'
import type { HookEvents } from '../src/hooks/bus.ts'
import { activateLore, type Candidate } from '../src/lore/activation.ts'
import { loreSettings } from '../src/lore/settings.ts'
import { entrySchema } from '../src/lore/store.ts'
import type { Block } from '../src/prompt/blocks.ts'
import { estimate, limits, messageCost, textCost } from '../src/prompt/budget.ts'
import type { PromptReport } from '../src/prompt/compile.ts'
import { planGeneration } from '../src/prompt/generation.ts'
import { prepareLayout } from '../src/prompt/layout.ts'
import { TokenCounters, TokenMeter } from '../src/prompt/token-counter.ts'
import { models, resolveModel } from '../src/providers/models.ts'
import { ChatSession } from '../src/runtime/session.ts'
import { defaultPreferences } from '../src/storage/preferences.ts'
import { installFixture } from './tool-fixture.ts'

const model = resolveModel('compatible/vendor/model')
const system: SystemMessage = { role: 'system', content: '', timestamp: 0 }

test('Token counters resolve per store and model, support nested model IDs and dispose safely', () => {
  const counters = new TokenCounters()
  const controller = new AbortController()
  const fallback = () => 12
  const exact = () => 3
  assert.equal(planGeneration(model, defaultPreferences).createMeter(), undefined)
  const remove = counters.register('compatible/*', fallback)
  const clear = counters.register('compatible/vendor/model', exact, { signal: controller.signal })
  assert.equal(counters.resolve(model), exact)
  assert.equal(counters.resolve({ provider: 'compatible', id: 'other' }), fallback)
  assert.equal(counters.resolve({ provider: 'deepseek', id: model.id }), undefined)
  assert.equal(new TokenCounters().resolve(model), undefined)
  for (const key of ['bad', '*/*', 'compatible/', 'compatible/a*', 'compatible/*']) {
    assert.throws(() => counters.register(key, exact), { code: 'INVALID_TOKEN_COUNTER' })
  }
  const active = planGeneration(model, defaultPreferences, {}, counters.resolve(model))
  controller.abort()
  assert.equal(counters.resolve(model), fallback)
  assert.equal(active.createMeter()?.measure('unchanged'), 3)
  counters.register('compatible/vendor/model', exact)
  clear()
  remove()
  assert.equal(counters.resolve(model), exact)
  counters.clear()
  assert.equal(counters.resolve(model), undefined)
})

test('A meter counts each fragment once across tool rounds, then resets for the next speaker', () => {
  const calls: string[] = []
  const plan = planGeneration(model, defaultPreferences, {}, (text) => {
    calls.push(text)
    return text.length
  })
  const first = plan.createMeter()!
  const next = plan.createMeter()!
  const block: Block = {
    id: 'profile',
    source: 'card',
    role: 'system',
    text: 'profile',
    placement: 'before',
    order: 1,
    priority: 1,
    required: true,
  }
  const history: Message[] = [{ role: 'user', content: '你好', timestamp: 1 }]
  const show = (pending: Message[], meter = first) =>
    prepareLayout(system, history, [block], plan.budget, meter)(pending)
  const preview = show([])
  assert.equal(preview.tokens, 8 + 7 + 8 + 2)
  assert.equal(preview.placements[0]?.tokens, 7)
  const action = fauxAssistantMessage(fauxToolCall('lookup', { query: 'secret' }), { stopReason: 'toolUse' })
  const output: Message = {
    role: 'toolResult',
    toolName: 'lookup',
    toolCallId: 'secret-id',
    content: [{ type: 'text', text: 'secret text' }],
    isError: false,
    timestamp: 2,
  }
  const pending = [action, output]
  assert.equal(show(pending).tokens, preview.tokens + messageCost(action) + messageCost(output))
  assert.deepEqual(calls, ['profile', '你好'])
  show([], next)
  assert.deepEqual(calls, ['profile', '你好', 'profile', '你好'])
  assert.equal(first.source, 'local')
})

test('Only visible plain text reaches a counter and the result determines whole-turn trimming', () => {
  const seen: string[] = []
  const meter = new TokenMeter((text) => {
    seen.push(text)
    return text === 'long' ? 1000 : text.length
  })
  const pending = fauxAssistantMessage(
    [{ type: 'text', text: 'unfinished' }, fauxToolCall('tool', { key: 'private' })],
    { stopReason: 'toolUse' },
  )
  assert.equal(messageCost(pending, meter), messageCost(pending))
  const privateReply = fauxAssistantMessage([
    { type: 'thinking', thinking: 'reasoning' },
    { type: 'text', text: 'body' },
  ])
  messageCost(privateReply, meter)
  assert.deepEqual(seen, ['body'])
  const history: Message[] = [
    { role: 'user', content: 'long', timestamp: 1 },
    localReply('answer'),
    { role: 'user', content: 'latest', timestamp: 2 },
  ]
  const budget = { ...limits(model), available: 90 }
  assert.equal(prepareLayout(system, history, [], budget)([]).omittedMessages, 0)
  const result = prepareLayout(system, history, [], budget, meter)([])
  assert.equal(result.omittedMessages, 2)
  assert.equal(result.messages.at(-1)?.content, 'latest')
  assert.throws(() => prepareLayout(system, history.slice(0, 1), [], budget, meter)([]), {
    code: 'CONTEXT_BUDGET_EXCEEDED',
  })
})

test('Invalid, failing, and asynchronous token counters fall back without disrupting generation', async () => {
  for (const value of [
    0,
    -1,
    NaN,
    Infinity,
    1.2,
    Number.MAX_SAFE_INTEGER + 1,
    Promise.reject(new Error('test failure')),
  ]) {
    const meter = new TokenMeter(() => value as number)
    assert.equal(textCost('中文', meter), estimate('中文'))
    assert.equal(meter.source, 'estimate')
  }
  await tick()
  let attempts = 0
  const meter = new TokenMeter(() => {
    if (++attempts > 1) throw new Error('counter failed')
    return 2
  })
  assert.equal(textCost('cached', meter), 2)
  assert.equal(textCost('failed', meter), estimate('failed'))
  assert.equal(textCost('cached', meter), 2)
  assert.equal(textCost('next', meter), estimate('next'))
  assert.equal(attempts, 2)
  assert.equal(meter.source, 'mixed')
})

test('Card and shared lore budgets use the same meter, with linear work across recursive scans', () => {
  const input: Candidate[] = Array.from({ length: 500 }, (_, index) => ({
    key: String(index),
    source: 'world',
    entry: entrySchema.parse({ keys: [`term${index}`], content: `term${index + 1}` }),
  }))
  const scan = {
    settings: loreSettings.parse({ loreBudget: 501 }),
    maxContext: 8192,
    trigger: 'normal',
    turn: 1,
    recent: ['term0'],
    previous: new Map<string, number>(),
    expand: (s: string) => s,
  }
  const calls: string[] = []
  const meter = new TokenMeter((text) => {
    calls.push(text)
    return 1
  })
  const result = activateLore(input, { ...scan, meter })
  assert.equal(result.accepted.length, 500)
  assert.equal(calls.length, 500)
  assert.ok(calls.every((line) => /^term\d+\n$/.test(line)))
  assert.deepEqual(activateLore(input, { ...scan, meter: new TokenMeter(() => -1) }), activateLore(input, scan))
  const card: Candidate = { ...input[0]!, source: 'character' }
  assert.equal(activateLore([card], { ...scan, cardBudget: 1 }).accepted.length, 0)
  assert.equal(activateLore([card], { ...scan, cardBudget: 1, meter }).accepted.length, 1)
})

test('The host counter drives both preview and generation without leaking private text or stale costs', async (t) => {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  const old = models.getProvider('deepseek')
  const apiKey = process.env.DEEPSEEK_API_KEY
  const mock = fauxProvider({ provider: 'deepseek', models: [{ id: 'counter' }] })
  const route = 'deepseek/counter'
  models.setProvider(mock.provider)
  process.env.DEEPSEEK_API_KEY = 'test-token-key'
  t.after(() => {
    if (old) models.setProvider(old)
    if (apiKey === undefined) delete process.env.DEEPSEEK_API_KEY
    else process.env.DEEPSEEK_API_KEY = apiKey
    store.close()
  })
  const actor = store.characters.create({ name: 'Ada' })
  const hidden = store.characters.create({ name: 'Bee', description: 'private-bio' })
  const world = store.worlds.create('Town')
  for (const p of [actor, hidden]) store.cast.add(world.id, p.id)
  const chat = store.start(world.id, { actors: [actor.id, hidden.id], muted: [] })
  const current = store.play.append(chat, { kind: 'comment', text: 'private-note' }).cursor
  store.lore.add(
    world.id,
    [
      { content: 'private-lore', constant: true, characterIds: [hidden.id] },
      { content: 'public-lore', constant: true },
    ],
    current,
  )
  const session = new ChatSession(store, current)
  installFixture(session)
  const seen: string[] = []
  const remove = store.hooks.api.registerTokenCounter(route, (text) => {
    seen.push(text)
    return text.length
  })
  const op = { type: 'ask' as const, text: 'hello' }
  const preview = session.preview(route, op)
  assert.equal(preview.tokenSource, 'local')
  assert.equal(preview.estimated, true)
  assert.equal(preview.placements.find((p) => p.id === 'lore')?.tokens, 'public-lore'.length)
  assert.equal(mock.state.callCount, 0)
  assert.ok(seen.includes('public-lore\n'))
  assert.doesNotMatch(seen.join(' '), /private-bio|private-lore|private-note|test-token-key/)
  const reports: PromptReport[] = []
  const starts: HookEvents['request.started'][] = []
  const finishes: HookEvents['request.finished'][] = []
  session.onPrompt((report) => reports.push(report))
  store.hooks.api.on('request.started', (event) => starts.push(event))
  store.hooks.api.on('request.finished', (event) => finishes.push(event))
  const call = fauxAssistantMessage(fauxToolCall('fixture', {}), { stopReason: 'toolUse' })
  const reply = fauxAssistantMessage('reply')
  mock.setResponses([call, reply])
  await session.ask(route, op.text)
  assert.equal(reports.length, 2)
  assert.equal(reports[0]?.tokens, preview.tokens)
  assert.ok(reports[1]!.tokens > reports[0]!.tokens)
  // Pi's faux adapter computes its own usage and cache hits. Compare the per-request reports to its saved replies.
  const expected = store.transcript(session.currentChat!).flatMap((m) =>
    m.role === 'assistant'
      ? [
          {
            inputTokens: m.usage.input,
            outputTokens: m.usage.output,
            cacheRead: m.usage.cacheRead,
            cacheWrite: m.usage.cacheWrite,
          },
        ]
      : [],
  )
  assert.equal(expected.length, 2)
  assert.ok(expected[0]!.cacheWrite > 0)
  assert.ok(expected[1]!.cacheRead > 0)
  assert.deepEqual(
    reports.map((s) => s.usage),
    expected,
  )
  assert.deepEqual(
    starts.map((s) => s.tokens),
    reports.map((s) => s.tokens),
  )
  assert.deepEqual(
    starts.map((s) => s.tokenSource),
    ['local', 'local'],
  )
  assert.deepEqual(
    finishes.map(({ inputTokens, outputTokens, cacheRead, cacheWrite }) => ({
      inputTokens,
      outputTokens,
      cacheRead,
      cacheWrite,
    })),
    expected,
  )
  assert.deepEqual(
    finishes.map((s) => s.request),
    [1, 2],
  )
  assert.equal(seen.filter((s) => s === 'public-lore\n').length, 2)
  assert.doesNotMatch(
    seen.join(' '),
    /private-bio|private-lore|private-note|test-token-key|fixture response|Test fixture/,
  )
  assert.doesNotMatch(JSON.stringify({ reports, starts, finishes }), /public-lore|fixture response|test-token-key/)
  remove()
  assert.equal(session.preview(route, op).tokenSource, 'estimate')
})
