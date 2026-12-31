import assert from 'node:assert/strict'
import { test } from 'node:test'
import { activateLore, activationSteps, type Candidate } from '../src/lore/activation.ts'
import { loreSettings } from '../src/lore/settings.ts'
import { entrySchema, type LoreEntry } from '../src/lore/store.ts'
import { runSteps } from '../src/prompt/work.ts'
import { WorkerQueue } from '../src/runtime/worker-queue.ts'

type Scan = Parameters<typeof activationSteps>[1]

function rule(key: string, keys: string[], options: Partial<LoreEntry> = {}): Candidate {
  return { key, entry: entrySchema.parse({ keys, content: key, ...options }), source: 'world' }
}

function scan(entries: Candidate[], recent: string[], options: Partial<Scan> = {}) {
  return runSteps(
    activationSteps(entries, {
      recent,
      settings: loreSettings.parse({ recursive: false }),
      maxContext: 500000,
      expand: (value) => value,
      trigger: 'normal',
      turn: 1,
      previous: new Map(),
      random: () => 0,
      ...options,
    }),
    new AbortController().signal,
  )
}

test('Hundreds of different expressions share a long scan buffer and preserve book order', async (t) => {
  const entries = Array.from({ length: 300 }, (_, i) => rule(String(i), [`/^\\x01Rain(?:!|x${i})/gi`]))
  const submit = t.mock.method(WorkerQueue.prototype, 'submit')
  const result = await scan(entries, [`Rain!${'山'.repeat(60000)}`])
  assert.deepEqual(
    result.accepted.map((item) => item.key),
    entries.map((item) => item.key),
  )
  assert.deepEqual(result.excluded, [])
  // Scheduling can split any packet on a busy host. Test grouping, not wall time.
  const first = submit.mock.calls[0]!.arguments[0] as { input: string; patterns: RegExp[] }
  assert.equal(first.input.length, 60006)
  assert.ok(first.patterns.length > 1)
  const processed = await Promise.all(submit.mock.calls.map((c) => c.result as Promise<unknown[]>))
  assert.equal(
    processed.reduce((n, items) => n + items.length, 0),
    entries.length,
  )
})

test('Scoring uses every hit, while ordinary decisions preserve short-circuiting and macro order', async () => {
  const calls: string[] = []
  const entries = [
    rule('primary only', ['/r(a+)in/i'], { group: 'weather' }),
    rule('higher score', ['/r(a+)in/i', '/s(n+)ow/i'], { group: 'weather', secondary: ['/s(n+)ow/i'], logic: 'all' }),
    rule('explicit', ['r(a+)in', '/not-here/i'], { useRegex: true }),
    rule('invalid list', ['r(a+)in', '['], { useRegex: true }),
    rule('literal', ['/r(a+)in/i'], { useRegex: false }),
    rule('decided', ['/r(a+)in/i', '{{unused}}']),
    rule('dynamic', ['{{weather}}'], { secondary: ['/s(n+)ow/i', '/s(u+)n/i'], logic: 'notAll' }),
    rule('excluded', ['rain'], { secondary: ['/s(n+)ow/i'], logic: 'none' }),
  ]
  const result = await scan(entries, ['Rain and snow'], {
    settings: loreSettings.parse({ recursive: false, useGroupScoring: true }),
    expand(key) {
      if (!key.startsWith('{{')) return key
      calls.push(key)
      return '/r(a+)in/i'
    },
  })
  assert.deepEqual(calls, ['{{weather}}'])
  assert.deepEqual(
    result.accepted.map((item) => item.key),
    ['higher score', 'explicit', 'decided', 'dynamic'],
  )
})

test('A shared expression is scoped by history depth, fields, recursion pass and concurrent scan', async () => {
  const same = ['/d(o+)r/ig']
  const entries = [
    rule('near', same, { scanDepth: 1 }),
    rule('far', same, { scanDepth: 2 }),
    rule('profile', same, { scanDepth: 1, matchPersonaDescription: true }),
    rule('step', ['/^\\x01r(a+)in/iy'], { content: 'door' }),
    rule('repeat', ['/^\\x01r(a+)in/iy']),
  ]
  const [past, profile, recursive] = await Promise.all([
    scan(entries, ['door', 'snow']),
    scan(entries, ['snow'], { fields: { personaDescription: 'door' } }),
    scan(entries, ['rain'], { settings: loreSettings.parse({ recursive: true }) }),
  ])
  assert.deepEqual(
    past.accepted.map((item) => item.key),
    ['far'],
  )
  assert.deepEqual(
    profile.accepted.map((item) => item.key),
    ['profile'],
  )
  assert.deepEqual(
    recursive.accepted.map(({ key, reason }) => [key, reason]),
    [
      ['step', 'keyword'],
      ['repeat', 'keyword'],
      ['near', 'recursive'],
      ['far', 'recursive'],
      ['profile', 'recursive'],
    ],
  )
})

test('Yielding after every expression keeps all remaining decisions including late secondary matches', (t) => {
  let time = 0
  t.mock.method(performance, 'now', () => (time += 100))
  const entries = [
    rule('one', ['/f(oo)/', '/r(ai)n/']),
    rule('two', ['/s(no)w/'], { secondary: ['/r(ai)n/', '/s(no)w/'], logic: 'all' }),
    rule('three', ['/n(e)ver/', '/again(s)t/']),
    rule('four', ['/s(no)w/'], { secondary: ['/n(e)ver/'], logic: 'none' }),
  ]
  const result = activateLore(entries, {
    recent: ['rain snow'],
    settings: loreSettings.parse({ recursive: false }),
    turn: 1,
    trigger: 'normal',
    maxContext: 50000,
    previous: new Map(),
    expand: (key) => key,
  })
  assert.deepEqual(
    result.accepted.map((x) => x.key),
    ['one', 'two', 'four'],
  )
})

test('Cancellation never publishes a partial batch or leaks its matches to the next scan', async (t) => {
  const controller = new AbortController()
  const start = Promise.withResolvers<void>()
  const submit = WorkerQueue.prototype.submit
  t.mock.method(
    WorkerQueue.prototype,
    'submit',
    function (this: WorkerQueue<unknown, unknown>, input: unknown, signal: AbortSignal) {
      const result = submit.call(this, input, signal)
      start.resolve()
      return result
    },
  )
  const entries = Array.from({ length: 100 }, (_, i) => rule(String(i), [`/r(ai)n|${i}/`]))
  const task = runSteps(
    activationSteps(entries, {
      recent: ['rain'],
      settings: loreSettings.parse({ recursive: false }),
      turn: 1,
      trigger: 'normal',
      maxContext: 50000,
      previous: new Map(),
      expand: (key) => key,
    }),
    controller.signal,
  )
  await start.promise
  controller.abort()
  await assert.rejects(task, { name: 'AbortError' })
  assert.deepEqual((await scan(entries, ['snow'])).accepted, [])
})
