import assert from 'node:assert/strict'
import { test } from 'node:test'
import { segments } from '../src/plugins/markup.ts'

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
