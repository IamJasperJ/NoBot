import assert from 'node:assert/strict'
import { test } from 'node:test'
import { activateLore, type Candidate } from '../src/lore/activation.ts'
import { emptyCost, joinCost, lineCost, loreCost } from '../src/lore/budget.ts'
import { loreSettings } from '../src/lore/settings.ts'
import { entrySchema } from '../src/lore/store.ts'
import { completionCounter } from '../src/prompt/encoding.ts'
import { TokenMeter } from '../src/prompt/token-counter.ts'
import { finish } from '../src/prompt/work.ts'

test('Each nonempty recursion buffer is framed once and respects the strict budget boundary', () => {
  const input: Candidate[] = ['cloud', 'storm'].map((content, i) => ({
    key: content,
    source: 'world',
    entry: entrySchema.parse({ keys: [i ? 'cloud' : 'rain'], content }),
  }))
  const meter = new TokenMeter(completionCounter('gpt-4'), true)
  const scan = (loreBudget: number) =>
    activateLore(input, {
      settings: loreSettings.parse({ loreBudget }),
      meter,
      maxContext: 4096,
      turn: 1,
      recent: ['rain'],
      previous: new Map(),
      trigger: 'normal',
      expand: (s) => s,
    }).accepted.map((c) => c.key)
  const first = meter.measure('cloud\n')! + 6
  const second = first + meter.measure('storm\n')! + 6
  assert.deepEqual(scan(first), [])
  assert.deepEqual(scan(first + 1), ['cloud'])
  assert.deepEqual(scan(second), ['cloud'])
  assert.deepEqual(scan(second + 1), ['cloud', 'storm'])
})

test('Incremental world-info costs match whole-buffer BPE for appended and prepended fragments', () => {
  for (const encoding of ['cl100k_base', 'o200k_base'] as const) {
    const meter = new TokenMeter(completionCounter('test', encoding), true)
    const lines = ['North', 'Gate!', '/road', '\n\ninside', '南方。', '//', '/path', 'Night']
    for (const prepend of [false, true]) {
      let text = ''
      let cost = emptyCost
      for (const line of lines) {
        const next = finish(lineCost(line, meter))
        text = prepend ? `${line}\n${text}` : `${text + line}\n`
        cost = finish(prepend ? joinCost(next, cost, meter) : joinCost(cost, next, meter))
        assert.equal(loreCost(cost, meter), meter.measure(text)! + 6)
      }
    }
  }
})

test('An overflow stops ordinary recursion but does not suppress exempt delayed levels', () => {
  const input: Candidate[] = [
    { content: 'large text' },
    { content: 'blocked', delayUntilRecursion: 1 },
    { content: 'allowed', delayUntilRecursion: 2, ignoreBudget: true },
  ].map((data) => ({ key: data.content, source: 'world', entry: entrySchema.parse({ constant: true, ...data }) }))
  const result = activateLore(input, {
    settings: loreSettings.parse({ loreBudget: 1 }),
    maxContext: 4096,
    turn: 1,
    recent: ['rain'],
    previous: new Map(),
    trigger: 'normal',
    expand: (s) => s,
  })
  assert.deepEqual(
    result.accepted.map((c) => c.key),
    ['allowed'],
  )
  assert.equal(result.summary.overflow, true)
})

test('Repeated slash-only lines bound the retokenized edge and report the split', () => {
  const meter = new TokenMeter(completionCounter('gpt-4o'), true)
  const line = finish(lineCost('/'.repeat(256), meter))
  let cost = emptyCost
  for (let i = 0; i < 100; i++) cost = finish(joinCost(cost, line, meter))
  assert.ok(cost.last.length <= 4096)
  assert.equal(meter.source, 'mixed')
})
