import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { type TestContext, test } from 'node:test'
import { type RegexRule, regexRule } from '../shared/regex.ts'
import { ChatStore } from '../src/chats/store.ts'
import { chatMacros } from '../src/macros/chat.ts'
import { applyRules, compileRule, usesRegexMacros } from '../src/regex/apply.ts'
import { restoreRenderer } from '../src/regex/bindings.ts'
import { parseCardRules } from '../src/regex/card.ts'

const base: RegexRule = {
  name: 'Tag',
  pattern: '(?<label>abc)',
  flags: 'g',
  role: 'both',
  scope: 'display',
  replacement: '$1',
  enabled: true,
  priority: 5,
}

function fixture(t: TestContext) {
  const db = new DatabaseSync(':memory:')
  const store = new ChatStore(db)
  t.after(() => store.close())
  const a = store.characters.create({ name: 'A+B' })
  const b = store.characters.create({ name: 'B' })
  const user = store.characters.create({ name: '$1{{char}}' })
  const start = store.start(1, { actors: [a.id, b.id], muted: [], player: user.id })
  const chat = store.variables.update(start, { name: 'mood', characterId: null, value: '好$1{{user}}' })
  const actor = (id: string) => store.participants.summary(chat).find((p) => p.characterId === id)!.id
  const ai = actor(a.id)
  const other = actor(b.id)
  const { regex } = chatMacros(db, chat, { speaker: ai, now: Date.UTC(2025, 8, 2, 10) })
  const run = (text: string, patch: Partial<RegexRule>) =>
    applyRules([{ ...base, ...patch }], (transform) => transform('assistant', text, 0, ai), regex)
  return { run, ai, other, regex, store, chat }
}

test('Session replacement variables and capture values never become executable source', (t) => {
  const { run } = fixture(t)
  assert.equal(
    run('abc', { replacement: '{{char}} {{user}} {{getvar::mood}} {{.mood}} {{match}}-$0-$1-$<label>-$&-$$' }),
    'A+B $1{{char}} 好$1{{user}} 好$1{{user}} abc-abc-abc-abc-abc-$',
  )
  assert.equal(
    run('abc', {
      pattern: '(?<char>abc)',
      replacement: '$<char> {{char}} {{match}}1 {{reverse::{{match}}}} {{if true}}$<char>{{/if}}',
    }),
    'abc A+B abc1 cba abc',
  )
  assert.equal(run('abc', { replacement: '{{if .mood}}$1{{else}}none{{/if}}-{{reverse::$<label>}}' }), 'abc-cba')
  assert.equal(
    run('{{setvar::secret::99}}', { pattern: '(.+)', replacement: '{{if true}}$1{{/if}}' }),
    '{{setvar::secret::99}}',
  )
  assert.equal(run('abc', { replacement: '{{random::first::first}}-{{roll::1d1}}-{{isodate}}' }), 'first-1-2025-09-02')
})

test('Global shorthand and JSON reads stay separate from regex captures on the main thread and in worker snapshots', (t) => {
  const { store, chat, regex, ai } = fixture(t)
  const docs = store.variables.documents
  const before = docs.replace(chat, 'global', docs.read(chat, 'global').token, {
    mood: '$1{{char}}',
    hero: { badge: '$<label>' },
    items: '["$&"]',
    prefix: 'a+b',
  })
  const rule = {
    ...base,
    pattern: '^{{$prefix}}:(?<label>.+)$',
    substituteRegex: 2 as const,
    replacement: '{{$mood}}|{{getglobalvarkey::hero::badge}}|{{getglobalvarindex::items::0}}|$1|$<label>|$$',
  }
  const { rules } = parseCardRules(
    [{ placement: [2], findRegex: rule.pattern, substituteRegex: 2, replaceString: rule.replacement }],
    { char: 'Guide', user: 'Player' },
  )
  assert.equal(rules[0]?.view.problem, undefined)
  assert.ok(rules[0]?.rule)
  const snapshot = structuredClone(regex.snapshot!(new Set([ai])))
  assert.deepEqual([...snapshot.names.keys()], [null, ai])
  for (const renderer of [regex, restoreRenderer(snapshot)]) {
    const replace = (text: string) => applyRules([rule], (transform) => transform('assistant', text, 0, ai), renderer)
    assert.equal(replace('a+b:abc'), '$1{{char}}|$<label>|$&|abc|abc|$')
    assert.equal(replace('aaab:abc'), 'aaab:abc')
    assert.equal(replace('a+b:{{$mood}}'), '$1{{char}}|$<label>|$&|{{$mood}}|{{$mood}}|$')
  }
  assert.deepEqual(docs.read(chat, 'global'), before)
})

test('Pattern substitutions are explicit and independent of replacement macros for local and card rules', (t) => {
  const { run, regex, ai } = fixture(t)
  const pattern = '{{char}}'
  const input = 'A+B AAAB {{char}}'
  assert.equal(run(input, { pattern, replacement: 'x' }), 'A+B AAAB x')
  assert.equal(run(input, { pattern, substituteRegex: 1, replacement: 'x' }), 'A+B x {{char}}')
  assert.equal(run(input, { pattern, substituteRegex: 2, replacement: 'x' }), 'x AAAB {{char}}')
  assert.equal(run(input, { pattern: '^{{char}} (AAAB)', substituteRegex: 2, replacement: '$1' }), 'AAAB {{char}}')
  assert.equal(regexRule.safeParse({ ...base, substituteRegex: 3 }).success, false)
  const { rules } = parseCardRules(
    [
      {
        scriptName: 'mood',
        placement: [1, 2],
        findRegex: '/^{{char}}:(.+)$/g',
        substituteRegex: 2,
        replaceString: '{{getvar::mood}} $1',
        trimStrings: ['{{char}}'],
      },
    ],
    { char: 'A+B', user: 'User' },
  )
  const card = rules[0]!
  assert.ok(card.rule)
  assert.equal(card.view.substituteRegex, 2)
  assert.equal(
    applyRules([{ ...card.rule, speakerId: ai }], (transform) => transform('user', 'A+B:A+Babc'), regex),
    '好$1{{user}} abc',
  )
})

test('Rules compile the contextual template once for each active author in a batch', (t) => {
  const { ai, other, regex } = fixture(t)
  const spy = t.mock.fn(regex)
  assert.equal(usesRegexMacros([base]), false)
  const rules = [{ ...base, replacement: '{{char}}' }]
  assert.equal(usesRegexMacros(rules), true)
  applyRules(
    rules,
    (transform) => {
      for (let i = 0; i < 50; i++) assert.equal(transform('assistant', 'abc', i, ai), 'A+B')
      assert.equal(transform('assistant', 'abc', 0, other), 'B')
      assert.equal(transform('user', 'abc', 0, 'player'), 'A+B')
    },
    spy,
  )
  assert.equal(spy.mock.callCount(), 3)
})

test('Card and session patterns cannot read hidden data or invoke a write macro', (t) => {
  const { chat, store } = fixture(t)
  for (const replacement of [
    '{{input}}',
    '{{lastUserMessage}}',
    '{{getprivate::secret}}',
    '{{setvar::mood::$1}}',
    '{{.mood++}}',
    '{{$mood++}}',
    '{{$mood = $1}}',
    '{{setglobalvar::mood::$1}}',
    '{{getglobalvarkey::hero}}',
    '{{hasglobalvar::hero::hp}}',
    '{{unknown}}',
  ]) {
    const { rules } = parseCardRules([{ placement: [2], findRegex: 'abc', replaceString: replacement }], {
      char: 'C',
      user: 'U',
    })
    assert.equal(rules[0]?.view.problem, 'macro', replacement)
    assert.throws(() => compileRule({ ...base, replacement }), { code: 'REGEX_MACRO' }, replacement)
    assert.throws(
      () => store.regex.change(chat, 0, undefined, { ...base, substituteRegex: 1, pattern: replacement }),
      { code: 'REGEX_MACRO' },
      replacement,
    )
  }
  assert.equal(store.regex.list(chat).revision, 0)
  assert.equal(store.variables.read(chat).entries[0]?.value, '好$1{{user}}')
})
