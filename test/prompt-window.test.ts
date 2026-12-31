import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Message, SystemMessage } from '@earendil-works/pi-ai'
import type { Block } from '../src/prompt/blocks.ts'
import { limits } from '../src/prompt/budget.ts'
import { prepareLayout } from '../src/prompt/layout.ts'
import { TokenMeter } from '../src/prompt/token-counter.ts'
import { resolveModel } from '../src/providers/models.ts'

const policy = { structured: true, midSystem: true, squash: false }
const capacity = limits(resolveModel('compatible/test'))
const system: SystemMessage = { role: 'system', content: '', timestamp: 0 }
const line = (content: string): Message => ({ role: 'user', content, timestamp: 0 })
const injection = (text: string, placement: number, required = false): Block => ({
  id: text,
  source: text,
  role: 'system',
  text,
  placement,
  order: 100,
  priority: 70,
  required,
})

// Five framing tokens per message and one per character, independent of the current tokenizer.
function layout(history: string[], blocks: Block[], available: number, omitted = new Set<number>()) {
  return prepareLayout(
    system,
    history.map(line),
    blocks,
    { ...capacity, available },
    new TokenMeter((s) => s.length, true),
    policy,
    omitted,
  )([])
}

test('A depth slot competes with history at its insertion point instead of floating to the retained edge', () => {
  const depth = [injection('rule', 1), injection('x', 2)]
  const history = ['old answer', 'now']
  const result = layout(history, depth, 23)
  assert.deepEqual(
    result.messages.map((m) => m.content),
    ['rule', 'now'],
  )
  assert.equal(result.omittedMessages, 1)
  assert.deepEqual(result.excluded, [{ id: 'x', reason: 'budget' }])
  // A hidden row still occupies its original slot, at zero cost.
  const hidden = layout(history, depth, 23, new Set([0]))
  assert.deepEqual(
    hidden.messages.map((m) => m.content),
    ['x', 'rule', 'now'],
  )
  assert.equal(hidden.filteredMessages, 1)
  assert.equal(hidden.tokens, 23)
  const middle = layout(['a', 'b', 'c', 'now'], depth, 29, new Set([2]))
  assert.deepEqual(
    middle.messages.map((m) => m.content),
    ['b', 'x', 'rule', 'now'],
  )
})

test('Depth slots share one framing charge and remain atomic at the exact budget boundary', () => {
  const group = [injection('A', 1), injection('B', 1)]
  const fits = layout(['old', 'now'], group, 16)
  assert.equal(fits.tokens, 16)
  assert.equal(
    Object.values(fits.blockTokens).reduce((sum, n) => sum + n, 0),
    fits.tokens,
  )
  assert.deepEqual(
    fits.messages.map((m) => m.content),
    ['A\nB', 'now'],
  )
  assert.deepEqual(
    fits.placements.map((b) => b.message),
    [0, 0],
  )
  const cut = layout(['old', 'now'], group, 15)
  assert.deepEqual(
    cut.messages.map((m) => m.content),
    ['now'],
  )
  assert.equal(cut.excluded.length, 2)
  const forced = layout(['old', 'now'], [injection('A', 1, true), injection('B', 1)], 15)
  assert.deepEqual(
    forced.messages.map((m) => m.content),
    ['A', 'now'],
  )
  const oversized = layout(['now'], [injection('extra', 0)], 8)
  assert.deepEqual(
    oversized.messages.map((m) => m.content),
    ['now'],
  )
  assert.throws(() => layout(['now'], [], 7), { code: 'CONTEXT_BUDGET_EXCEEDED' })
})

test('Pinned and ordinary examples stop at the first incomplete dialogue', () => {
  for (const priority of [25, 100]) {
    const examples: Block[] = ['first', 'a'.repeat(80), 'last'].map((body) => ({
      ...injection(`User: ${body}`, 0),
      placement: 'before',
      priority,
      id: 'dialogueExamples',
      example: { marker: '', user: 'User', actors: ['Guide'], grouped: false },
    }))
    const result = layout(['now'], examples, 68)
    assert.deepEqual(
      result.messages.map((m) => m.content),
      ['first', 'now'],
    )
    assert.equal(result.excluded.length, 2)
  }
})
