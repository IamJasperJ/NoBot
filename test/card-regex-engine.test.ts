import assert from 'node:assert/strict'
import { test } from 'node:test'
import { importedPatternLimit, importedReplacementLimit, type RegexRule, ruleLimit } from '../shared/regex.ts'
import { applyRules } from '../src/regex/apply.ts'
import { parseCardRules } from '../src/regex/card.ts'

const names = { char: 'A+B', user: 'Lin' }
const base = { scriptName: 'Label', findRegex: '/RAW-(\\d+)/gi', replaceString: 'v$1', placement: [2] }
function parse(patch: Partial<Record<string, unknown>> = {}) {
  const [result] = parseCardRules([{ ...base, ...patch }], names).rules
  assert.ok(result?.rule)
  return result.rule
}

test('Card script order, default state and supported projections remain distinct from per-chat authorizations', () => {
  const scripts = [
    { ...base, disabled: true, markdownOnly: true, minDepth: -1, maxDepth: 0 },
    { ...base, placement: [1], promptOnly: true },
    { ...base, placement: [1, 2, 5], markdownOnly: true, promptOnly: true },
    base,
  ]
  const original = structuredClone(scripts)
  const { rules, truncated } = parseCardRules(scripts, names)
  assert.equal(truncated, 0)
  assert.deepEqual(scripts, original)
  assert.ok(rules.every((r) => r.rule && !r.view.enabled))
  assert.deepEqual(
    rules.map(({ view: v }) => [v.index, v.role, v.scope, v.defaultEnabled]),
    [
      [0, 'assistant', 'display', false],
      [1, 'user', 'context', true],
      [2, 'both', 'both', true],
      [3, 'assistant', 'both', true],
    ],
  )
  assert.equal(rules[0]?.rule?.minDepth, null)
  assert.equal(rules[0]?.rule?.maxDepth, 0)
  assert.deepEqual(rules[2]?.view.sources, ['user', 'assistant', 'world'])
  assert.equal(rules[2]?.view.partial, undefined)
})

test('Mixed placements run once per matching source, with optional world depth and no implicit player match', () => {
  const rule = parse({ placement: [3, 5, 6, 99], promptOnly: true, minDepth: 2, maxDepth: 2 })
  assert.deepEqual(rule.sources, ['command', 'world', 'reasoning'])
  applyRules([rule], (project) => {
    for (const source of ['command', 'world', 'reasoning'] as const) {
      assert.equal(project(source, 'raw-1', 2), 'v1')
      assert.equal(project(source, 'raw-1', 3), 'raw-1')
    }
    assert.equal(project('world', 'raw-1'), 'v1')
    assert.equal(project('assistant', 'raw-1', 2), 'raw-1')
    assert.equal(project('user', '<think>raw-1</think>', 2), '<think>raw-1</think>')
    assert.equal(project('assistant', '<think>raw-1', 2), '<think>raw-1')
    assert.equal(
      project('assistant', '<think>raw-1</think> raw-2 <reasoning>raw-3</reasoning>', 2),
      '<think>v1</think> raw-2 <reasoning>v3</reasoning>',
    )
  })
  const mixed = parse({ placement: [2, 6], replaceString: 'raw-$1!' })
  assert.equal(
    applyRules([mixed], (f) => f('assistant', '<think>raw-1</think>')),
    '<think>raw-1!</think>',
  )
})

test('Card and local rules run in order with inclusive depths and strict assistant ownership', () => {
  const rule = { ...parse({ placement: [1, 2], minDepth: 1, maxDepth: 2 }), speakerId: 'A' }
  const session: RegexRule = {
    name: 'prefix',
    role: 'both',
    scope: 'display',
    pattern: '^',
    flags: '',
    replacement: 'raw-0 ',
    priority: 1,
    enabled: true,
  }
  applyRules([session, rule], (transform) => {
    assert.equal(transform('assistant', 'RAW-1', 1, 'A'), 'v0 v1')
    assert.equal(transform('assistant', 'RAW-1', 2, 'A'), 'v0 v1')
    assert.equal(transform('assistant', 'RAW-1', 1, 'B'), 'raw-0 RAW-1')
    assert.equal(transform('assistant', 'RAW-1', 1, null), 'raw-0 RAW-1')
    assert.equal(transform('assistant', 'RAW-1', 0, 'A'), 'raw-0 RAW-1')
    assert.equal(transform('assistant', 'RAW-1', 3, 'A'), 'raw-0 RAW-1')
    assert.equal(transform('user', 'RAW-1', 1, 'player'), 'v0 v1')
  })
})

test('Card replacements support literal delimiters, named captures, match tokens, trimming and safe name expansion', () => {
  const script = parse({
    findRegex: '/<b>(?<value>.*?)<\\/b>/gs',
    replaceString: '{{CHAR}} {{User}}: $<value> / $1 / {{MATCH}} / $0 / $8$<absent>',
    trimStrings: ['{{user}}', '*'],
  })
  assert.deepEqual(JSON.parse(JSON.stringify(script)), script)
  assert.equal(
    applyRules([script], (f) => f('assistant', '<b>*LinOK*</b>')),
    'A+B Lin: OK / OK / <b>OK</b> / <b>OK</b> / ',
  )
  const first = parse({ findRegex: '(tag)', replaceString: '[$1]' })
  assert.equal(
    applyRules([first], (f) => f('assistant', 'tag tag')),
    '[tag] tag',
  )
  const zero = parse({ findRegex: '/(?=.)/gu', replaceString: '!' })
  assert.equal(
    applyRules([zero], (f) => f('assistant', '💬')),
    '!💬',
  )
  const literal = parseCardRules([{ ...base, findRegex: '(.+)', replaceString: '{{char}}-$1' }], {
    ...names,
    char: '$1',
  }).rules[0]!.rule!
  assert.equal(
    applyRules([literal], (f) => f('assistant', '{{user}}')),
    '$1-{{user}}',
  )
})

test('Pattern substitutions obey raw and escaped modes and never execute macros in captures', () => {
  const transform = (mode: number) => {
    const card = parse({ findRegex: '/{{char}}/g', replaceString: '!', substituteRegex: mode })
    return applyRules([card], (f) => f('assistant', 'A+B AAAB {{char}}'))
  }
  assert.equal(transform(0), 'A+B AAAB !')
  assert.equal(transform(1), 'A+B ! {{char}}')
  assert.equal(transform(2), '! AAAB {{char}}')
})

test('Malformed and unsupported card scripts are bounded and reported without dropping valid siblings', () => {
  const bad = [
    null,
    { ...base, placement: [9, 99] },
    { ...base, findRegex: '/(/g' },
    { ...base, findRegex: '/x/gg' },
    { ...base, replaceString: '{{setvar::secret::1}}' },
    { ...base, substituteRegex: 3 },
    { ...base, findRegex: 'x'.repeat(importedPatternLimit + 1) },
    { ...base, replaceString: 'x'.repeat(importedReplacementLimit + 1) },
    { ...base, minDepth: 4, maxDepth: 2 },
    { ...base, trimStrings: Array(33).fill('x') },
  ]
  const { rules, truncated } = parseCardRules([...bad, ...Array(ruleLimit).fill(base)], names)
  assert.equal(rules.length, ruleLimit)
  assert.equal(truncated, bad.length)
  assert.deepEqual(
    rules.slice(0, bad.length).map((r) => r.view.problem),
    ['invalid', 'placement', 'invalid', 'invalid', 'macro', 'macro', 'limit', 'limit', 'invalid', 'limit'],
  )
  assert.ok(rules.slice(0, bad.length).every((r) => !r.rule && !r.view.defaultEnabled))
  assert.ok(rules.at(-1)!.rule)
  assert.deepEqual(parseCardRules(undefined, names), { rules: [], truncated: 0 })
})

test('Character and session rules share a bounded projection budget', () => {
  const tooLong = parse({ findRegex: '(a+)', replaceString: '$1'.repeat(200) })
  assert.throws(() => applyRules([tooLong], (f) => f('assistant', 'a'.repeat(1000))), { code: 'REGEX_OUTPUT_LIMIT' })
  const slow = parse({ findRegex: '/^(a+)+$/' })
  assert.throws(() => applyRules([slow], (f) => f('assistant', `${'a'.repeat(80)}!`)), { code: 'REGEX_TIMEOUT' })
})

test('Capture references inside unsupported macro arguments are rejected before matching', () => {
  const bad = parseCardRules([{ ...base, replaceString: '{{setvar::hp::$1}}' }], names)
  assert.equal(bad.rules[0]?.view.problem, 'macro')
  assert.equal(bad.rules[0]?.rule, undefined)
  const symbols = { char: '[$1/\\].+', user: '(.*)' }
  const [result] = parseCardRules(
    [{ ...base, findRegex: '/^{{char}} {{user}}$/u', replaceString: '{{USER}} {{char}}', substituteRegex: '2' }],
    symbols,
  ).rules
  assert.ok(result?.rule)
  assert.equal(
    applyRules([result.rule], (f) => f('assistant', `${symbols.char} ${symbols.user}`)),
    `${symbols.user} ${symbols.char}`,
  )
})

test('Depth zero applies only to the newest message and a missing upper bound remains open-ended', () => {
  const latest = parse({ maxDepth: 0, replaceString: 'last-$1' })
  const older = parse({ minDepth: 1, maxDepth: -1, replaceString: 'older-$1' })
  applyRules([latest, older], (f) => {
    assert.equal(f('assistant', 'raw-1', 0), 'last-1')
    assert.equal(f('assistant', 'raw-1', 1), 'older-1')
    assert.equal(f('assistant', 'raw-1', 10000), 'older-1')
    assert.equal(f('user', 'raw-2', 0), 'raw-2')
  })
})

test('Imported static card markup shares the preset template budget and rejects executable templates', () => {
  const template = `<details><summary>Details</summary>${'a'.repeat(8000)}-$1</details>`
  const rule = parse({ replaceString: template, markdownOnly: true })
  assert.equal(
    applyRules([rule], (f) => f('assistant', 'RAW-2')),
    template.replace('$1', '2'),
  )
  const blocked = parseCardRules([{ ...base, replaceString: '<script>run()</script>' }], names)
  assert.equal(blocked.rules[0]?.view.problem, 'interactive')
})

test('An interactive template is limited to an explicit HTML document in the display projection', () => {
  const replaceString = ['```html', '<button onclick="NoBot.suggest(this.textContent)">$1</button>', '```'].join('\n')
  const result = parseCardRules(
    [
      { ...base, replaceString, markdownOnly: true },
      { ...base, replaceString, promptOnly: true },
    ],
    names,
  )
  assert.ok(result.rules[0]?.rule)
  assert.equal(result.rules[1]?.view.problem, 'interactive')
})
