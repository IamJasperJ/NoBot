import assert from 'node:assert/strict'
import { test } from 'node:test'
import { describeSections, segments, streamingSegments } from '../src/plugins/markup.ts'

const fold = { name: 'plan~', title: 'Plan', kind: 'fold', tone: 'rose', leading: true, recover: true }
const parse = (text, raw = text) => segments(text, raw, [fold])
test('Leading and paired sections keep ordinary dialogue outside the fold', () => {
  assert.deepEqual(parse('Plan</plan~>Reply'), [{ tag: fold, text: 'Plan' }, { text: 'Reply' }])
  assert.deepEqual(parse('a</plan~>b</plan~>Reply'), [{ tag: fold, text: 'a</plan~>b' }, { text: 'Reply' }])
  assert.deepEqual(parse('Start<plan~>A</plan~>B<plan~>C</plan~>'), [
    { text: 'Start' },
    { tag: fold, text: 'A' },
    { text: 'B' },
    { tag: fold, text: 'C' },
  ])
})
test('Recover only missing tagged spans and preserve filtered dialogue', () => {
  assert.deepEqual(parse('visible', '<plan~>Notes</plan~>private visible'), [
    { text: 'Notes', tag: fold },
    { text: 'visible' },
  ])
  assert.deepEqual(parse('a</plan~>visible', 'b</plan~>private visible'), [
    { text: 'a', tag: fold },
    { text: 'visible' },
  ])
})
test('Markdown examples and incomplete tags remain ordinary text', () => {
  for (const text of [
    '`x</plan~>`',
    '```html\n<plan~>x</plan~>\n```',
    '\\<plan~>x\\</plan~>',
    '> sample</plan~>',
    '<plan~>unfinished',
  ]) {
    assert.deepEqual(parse(text), [{ text }])
  }
})

test('Only live text can fold an unfinished opening tag with streaming enabled', () => {
  const rule = { ...fold, stream: true }
  const text = 'Start<plan~>Partial'
  assert.deepEqual(segments(text, text, [rule], true), [{ text: 'Start' }, { text: 'Partial', tag: rule }])
  assert.deepEqual(segments(text, text, [rule]), [{ text }])
  assert.deepEqual(segments(text, text, [fold], true), [{ text }])
})

test('A live display rule hides only complete state blocks, leaving source and code samples intact', () => {
  const tag = { name: 'rpg_state', title: 'State', kind: 'hide' }
  const sample = 'One<rpg_state>HP:7</rpg_state>Two'
  assert.deepEqual(segments(sample, sample, [tag]), [{ text: 'One' }, { text: 'Two' }])
  assert.deepEqual(segments(sample, sample, []), [{ text: sample }])
  const literal = '`<rpg_state>Example</rpg_state>`'
  assert.deepEqual(segments(literal, literal, [tag]), [{ text: literal }])
})

test('Streaming handles every prefix of hidden delimiters, respects case and keeps examples literal', () => {
  const tag = { name: 'Side', kind: 'hide', title: 'Aside', stream: true, caseSensitive: true }
  const open = '<Side>',
    close = '</Side>'
  for (let i = 1; i < open.length; i++)
    assert.deepEqual(streamingSegments(`First${open.slice(0, i)}`, [tag]), [{ text: 'First' }])
  for (let i = 0; i <= close.length; i++)
    assert.deepEqual(streamingSegments(`First${open}note${close.slice(0, i)}`, [tag]), [{ text: 'First' }])
  for (const text of ['a < b', '<side>lowercase</side>', '`<Side>code</Side>`'])
    assert.deepEqual(streamingSegments(text, [tag]), [{ text }])
  const content = 'One<Side>first</Side>Two<Side>last</Side>Three'
  assert.deepEqual(streamingSegments(content, [tag]), [{ text: 'One' }, { text: 'Two' }, { text: 'Three' }])
})

test('Reply diagnostics distinguish missing tags, unbalanced sections and a prefilled close-only section', () => {
  const description = (text) => describeSections(text, [fold])
  const first = description('  <scene>Text</scene>\n`<plan~>sample</plan~>`')
  assert.equal(first.first, 'scene')
  assert.deepEqual(
    first.sections.map((s) => [s.name, s.opened, s.closed]),
    [
      ['scene', 1, 1],
      ['plan~', 0, 0],
    ],
  )
  assert.deepEqual(description('Memo</plan~>Done').sections[0], {
    name: 'plan~',
    opened: 0,
    closed: 1,
    unmatched: true,
  })
  assert.equal(description('<plan~>A</plan~>Body<plan~>B</plan~>').sections[0].opened, 2)
  assert.equal(description('Body</plan~><plan~>').sections[0].unmatched, true)
})
