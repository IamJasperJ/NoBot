import assert from 'node:assert/strict'
import { test } from 'node:test'
import { activateLore, type Candidate } from '../src/lore/activation.ts'
import { loreSettings } from '../src/lore/settings.ts'
import { entrySchema } from '../src/lore/store.ts'
import { LoreVectorIndex } from '../src/lore/vectors.ts'

function candidate(key: string, content: string, extra: object = {}): Candidate {
  return { key, entry: entrySchema.parse({ content, vectorized: true, ...extra }), source: 'character' }
}

test('Cosine ranking uses visible entries only and recomputes embeddings after edits', () => {
  const calls: string[] = []
  const index = new LoreVectorIndex(
    (text) => {
      calls.push(text)
      if (text === '弱') return [300, 400]
      if (text === '反') return [-1, 0]
      return new Float32Array([1, 0])
    },
    { threshold: 0.5, limit: 1, queryDepth: 2 },
  )
  const one = candidate('a', '强')
  const two = candidate('b', '弱')
  const recent = ['忽略', '昨天', '今天']
  assert.deepEqual([...index.hits([two, one], recent)], ['a'])
  assert.deepEqual([...index.hits([two], recent)], ['b'])
  assert.deepEqual([...index.hits([candidate('b', '反')], recent)], [])
  assert.deepEqual(calls, ['昨天\n今天', '弱', '强', '昨天\n今天', '昨天\n今天', '反'])
})

test('Vector lookup skips empty candidate sets and handles invalid embeddings and model errors', () => {
  const called: string[] = []
  const index = new LoreVectorIndex((text) => {
    called.push(text)
    if (text === '异常') throw new Error('The test model is unavailable.')
    if (text === '异维') return [1]
    if (text === '无效') return [Infinity, 1]
    if (text === '零') return [0, 0]
    return [1, 0]
  })
  const ok = candidate('ok', '有效')
  assert.equal(
    index.hits([candidate('a', '停用', { enabled: false }), candidate('b', '关键词', { vectorized: false })], ['查询'])
      .size,
    0,
  )
  assert.equal(index.hits([ok], []).size, 0)
  assert.deepEqual(called, [])
  assert.equal(index.hits([ok], ['异常']).size, 0)
  assert.deepEqual(
    [...index.hits([...['异常', '异维', '无效', '零'].map((t) => candidate(t, t)), ok], ['查询'])],
    ['ok'],
  )
  assert.throws(() => new LoreVectorIndex(() => [0], { threshold: 2 }))
})

test('Vector matches supplement keywords and respect entry and generation restrictions', () => {
  const index = new LoreVectorIndex((text) => (text === '字面' ? [0, 1] : [1, 0]))
  const recent = ['出发']
  const entries = [
    candidate('v', '语义'),
    candidate('k', '字面', { keys: ['出发'] }),
    candidate('d', '禁用', { enabled: false }),
    candidate('f', '续写', { triggers: ['continue'] }),
  ]
  const scan = {
    recent,
    settings: loreSettings.parse({}),
    maxContext: 8192,
    expand: (s: string) => s,
    turn: 1,
    previous: new Map<string, number>(),
    trigger: 'normal',
  }
  assert.deepEqual(
    activateLore(entries, scan).accepted.map((a) => a.key),
    ['k'],
  )
  const result = activateLore(entries, { ...scan, vectors: index.hits.bind(index) })
  assert.deepEqual(
    result.accepted.map((a) => [a.key, a.reason]),
    [
      ['v', 'vector'],
      ['k', 'keyword'],
    ],
  )
})

test('Full vector search considers only visible, enabled entries', () => {
  const calls: string[] = []
  const index = new LoreVectorIndex(
    (text) => {
      calls.push(text)
      return [1, 1]
    },
    { allEntries: true, threshold: 1, limit: 1 },
  )
  const hidden = candidate('hidden', '停用', { enabled: false })
  const first = candidate('a', '角色甲专属', { vectorized: false })
  const second = candidate('b', '角色乙专属', { vectorized: false })
  assert.deepEqual([...index.hits([hidden, first], ['甲发言'])], ['a'])
  assert.deepEqual([...index.hits([hidden, second], ['乙发言'])], ['b'])
  assert.deepEqual(calls, ['甲发言', '角色甲专属', '乙发言', '角色乙专属'])
})
