import assert from 'node:assert/strict'
import { test } from 'node:test'
import { summarizeUsage } from '../shared/usage.ts'
import { extendReply, localReply, packReply } from '../src/chats/message.ts'

test('Pi cache components count once and reasoning stays inside output', () => {
  const measured = { inputTokens: 17, cacheRead: 130816, cacheWrite: 0, outputTokens: 2292, reasoningTokens: 477 }
  const summary = summarizeUsage(measured, 185672)
  assert.equal(summary.totalInput, 130833)
  assert.equal(summary.cacheRatio, 130816 / 130833)
  assert.equal(summary.estimateError, (185672 - 130833) / 130833)
  assert.equal(summary.reasoningRatio, 477 / 2292)
  assert.equal(summary.nonReasoningOutput, 1815)
  assert.equal(summarizeUsage({ ...measured, cacheWrite: 9 }).totalInput, 130842)
  assert.equal(summarizeUsage({ ...measured, reasoningTokens: 2292 }).nonReasoningOutput, 0)
  assert.equal(summarizeUsage({ ...measured, reasoningTokens: 0 }).reasoningRatio, 0)
})

test('Missing or inconsistent counters never produce fictitious totals or percentages', () => {
  assert.deepEqual(summarizeUsage({ inputTokens: 0, cacheRead: 0, cacheWrite: 0, outputTokens: 0 }), {})
  const partial = summarizeUsage({ inputTokens: 1, cacheRead: 100, outputTokens: 10 }, 100)
  assert.equal(partial.totalInput, undefined)
  assert.equal(partial.cacheRatio, undefined)
  assert.equal(partial.estimateError, undefined)
  assert.equal(partial.nonReasoningOutput, undefined)
  for (const invalid of [-1, 0.2, Number.NaN, Number.MAX_SAFE_INTEGER]) {
    assert.equal(summarizeUsage({ inputTokens: invalid, cacheRead: 1, cacheWrite: 3 }).totalInput, undefined)
    assert.equal(summarizeUsage({ outputTokens: 2, reasoningTokens: invalid }).reasoningRatio, undefined)
  }
})

test('Message usage keeps cache writes and combines reasoning across tool rounds and continuations', () => {
  function reply(reasoning?: number) {
    const message = localReply('Answer')
    message.provider = 'compatible'
    Object.assign(message.usage, { input: 4, cacheRead: 6, cacheWrite: 2, output: 8, reasoning })
    return message
  }
  const info = JSON.parse(extendReply([reply(1), reply(3)], [reply(4)]).info!)
  assert.partialDeepStrictEqual(info, { input: 12, cacheRead: 18, cacheWrite: 6, output: 24, reasoning: 8 })
  assert.equal(JSON.parse(packReply([reply(1), reply()]).info!).reasoning, undefined)
  assert.equal(JSON.parse(extendReply([reply()], [reply(1)]).info!).reasoning, undefined)
  assert.equal(JSON.parse(extendReply([localReply('Greeting')], [reply(2)]).info!).reasoning, 2)
})
