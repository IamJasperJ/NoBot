import assert from 'node:assert/strict'
import { test } from 'node:test'
import { z } from 'zod'
import { decodeBook, encodeBook } from '../src/lore/book-format.ts'
import { entrySchema, matchLore, readBook } from '../src/lore/store.ts'

const meta = {
  name: '灯塔',
  description: '潮汐记录',
  extensions: { editor: { theme: 'sea' } },
  scan_depth: 4,
  token_budget: 123,
  recursive_scanning: false,
}

test('V3 book and entry extensions survive skipped entries, editing and a JSON round trip', () => {
  const original = {
    id: 'coast',
    name: '海岸',
    keys: ['/sea/'],
    content: '潮汐',
    enabled: false,
    insertion_order: 8,
    use_regex: false,
    extensions: { scan_depth: 2, script: 'throw new Error()', vendor: { custom: [true, 0] } },
  }
  const decoded = decodeBook({
    spec: 'lorebook_v3',
    data: { ...meta, entries: [{ content: '受限', extensions: { personaId: 'private' } }, {}, original] },
  })
  assert.equal(decoded.skipped, 2)
  assert.equal(decoded.entries.length, 1)
  const item = decoded.entries[0]!
  assert.deepEqual(item.original, original)
  assert.equal(item.entry.scanDepth, 2)
  assert.ok(item.entry.excludeRecursion && item.entry.preventRecursion)
  item.entry.content = '浪涌'
  item.entry.enabled = true
  const encoded = encodeBook(decoded, decoded.entries)
  assert.equal(encoded.spec, 'lorebook_v3')
  const { entries, ...fields } = encoded.data
  assert.deepEqual(fields, meta)
  assert.equal(entries[0]?.id, 'coast')
  assert.deepEqual(entries[0]?.extensions, original.extensions)
  assert.equal(entries[0]?.use_regex, false)
  assert.equal(original.content, '潮汐')
  const round = readBook(JSON.parse(JSON.stringify(encoded)))
  assert.deepEqual(matchLore(round, 'sea'), [])
  assert.deepEqual(matchLore(round, '/sea/'), ['浪涌'])
})

test('Tavern object maps keep editable activation, ordering, positioning and vendor fields', () => {
  const decoded = decodeBook({
    entries: {
      a: {
        uid: 13,
        comment: '晴雨',
        key: ['rain'],
        keysecondary: ['cloud'],
        selective: true,
        selectiveLogic: 3,
        order: 9,
        content: '雨天',
        group: 'weather',
        useGroupScoring: true,
        matchScenario: true,
        extensions: {
          role: 2,
          position: 4,
          depth: 5,
          useProbability: false,
          scan_depth: 4,
          group_weight: 2,
          custom: 'xyz',
        },
      },
    },
  })
  const item = decoded.entries[0]!
  assert.equal(item.entry.position, 'depth')
  assert.equal(item.entry.role, 'assistant')
  Object.assign(item.entry, {
    position: 'outlet',
    outletName: 'weather',
    scanDepth: 8,
    groupWeight: 3,
    role: 'user',
    probability: 50,
    sticky: 1,
    triggers: ['normal'],
    useRegex: false,
  })
  const encoded = encodeBook(decoded, decoded.entries)
  assert.equal(encoded.data.entries[0]?.id, 13)
  assert.equal(encoded.data.entries[0]?.extensions.custom, 'xyz')
  assert.equal((item.original.extensions as Record<string, unknown>).group_weight, 2)
  const round = decodeBook(JSON.parse(JSON.stringify(encoded)))
  assert.deepEqual(JSON.parse(JSON.stringify(round.entries[0]?.entry)), JSON.parse(JSON.stringify(item.entry)))
})

test('Mixed auto keywords keep regex matching and escaped literals, including whole word boundaries', () => {
  const decoded = decodeBook({
    entries: [
      { key: ['a+b', '/rain/i'], content: 'A' },
      { key: ['snow'], content: 'B' },
      { key: ['hi.*bye'], use_regex: true, content: 'C' },
      { key: ['a', '['], use_regex: true, content: 'bad' },
    ],
  })
  assert.equal(decoded.skipped, 1)
  const encoded = encodeBook(decoded, decoded.entries)
  assert.deepEqual(
    encoded.data.entries.map((item) => item.use_regex),
    [true, false, true],
  )
  const entries = readBook(encoded)
  assert.deepEqual(matchLore(entries, 'RAIN'), ['A'])
  assert.deepEqual(matchLore(entries, 'a+b'), ['A'])
  assert.deepEqual(matchLore(entries, 'aaab xa+by'), [])
  assert.deepEqual(matchLore(entries, 'HI and BYE'), ['C'])
})

test('Export skips local restrictions and conditions that V3 cannot represent without widening a match', () => {
  const rows = [
    { content: 'actor', characterIds: ['A'] },
    { content: 'human', personaId: 'B' },
    { content: 'secondary', keys: ['/rain/'], secondary: ['snow'] },
    { content: 'secondary regular expression', keys: ['rain'], secondary: ['/snow/'] },
    { content: 'public', keys: ['rain'] },
  ].map((value) => ({ entry: entrySchema.parse(value) }))
  const data = encodeBook(meta, rows)
  assert.deepEqual(
    data.data.entries.map((item) => item.content),
    ['public'],
  )
  assert.equal(rows.length - data.data.entries.length, 4)
  assert.doesNotMatch(JSON.stringify(data), /actor|human|characterIds|personaId/)
})

test('Book-level filters and restrictions in the original entry never become public', () => {
  const raw = { content: 'private' }
  const filter = { characterFilter: { names: ['A'] } }
  for (const restrictions of [filter, { extensions: filter }]) {
    const blocked = decodeBook({ ...restrictions, entries: [raw, raw] })
    assert.equal(blocked.skipped, 2)
    assert.equal(blocked.entries.length, 0)
    const rows = [{ entry: entrySchema.parse(raw), original: { ...raw, ...restrictions } }]
    assert.equal(encodeBook(meta, rows).data.entries.length, 0)
    assert.equal(encodeBook({ ...meta, ...restrictions }, [{ entry: entrySchema.parse(raw) }]).data.entries.length, 0)
  }
})

test('A malformed envelope fails distinctly from an empty book', () => {
  for (const invalid of [
    undefined,
    {},
    { spec: 'lorebook_v3', entries: [] },
    { spec: 'future', entries: [] },
    { entries: 'invalid' },
    { entries: [], token_budget: -1 },
  ]) {
    assert.throws(() => decodeBook(invalid), z.ZodError)
  }
  assert.deepEqual(decodeBook({ entries: [] }), { name: '', description: '', extensions: {}, entries: [], skipped: 0 })
})
