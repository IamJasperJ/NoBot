import assert from 'node:assert/strict'
import { test } from 'node:test'
import { expandTemplate, type MacroOptions } from '../src/prompt/templates.ts'

const history = [
  { role: 'assistant', text: 'earlier' },
  { role: 'user', text: '{{outlet::private}}::{{char}}' },
  { role: 'assistant', text: 'latest' },
] as const

test('History macros use only the supplied messages, preserving literal braces and separators', () => {
  const words = '{{lastMessage}}|{{lastUserMessage}}|{{lastCharMessage}}'
  const vars = { char: 'Ada' }
  assert.equal(
    expandTemplate(words, vars, undefined, undefined, { history }),
    'latest|{{outlet::private}}::{{char}}|latest',
  )
  assert.equal(expandTemplate(words, vars), '||')
  assert.equal(
    expandTemplate(words, vars, undefined, undefined, { history: [history[1]] }),
    '{{outlet::private}}::{{char}}|{{outlet::private}}::{{char}}|',
  )
  assert.equal(
    expandTemplate(String.raw`\{\{char\}\} <USER> <BOT> <GROUP>`, { ...vars, user: '{{char}}', group: 'Ada, Jo' }),
    '{{char}} {{char}} Ada Ada, Jo',
  )
})

test('Scoped conditions resolve only selected branches and respect trim, negation, and whitespace flags', () => {
  const failures = new Set<string>()
  const calls: string[] = []
  const opts: MacroOptions = {
    resolve(name) {
      calls.push(name)
      return name === 'enabled' ? 'on' : undefined
    },
  }
  const tmpl =
    'A\r\n{{trim}}\n\n{{if enabled}}\n  first\n  {{if !personality}}second{{else}}{{forbidden}}{{/if}}\n{{else}}{{unexpected}}{{/if}}{{newline}}B'
  assert.equal(expandTemplate(tmpl, { personality: '' }, failures, undefined, opts), 'Afirst\nsecond\nB')
  assert.deepEqual(calls, ['enabled'])
  assert.equal(failures.size, 0)
  assert.equal(expandTemplate('{{#if true}}\n  kept \n{{/if}}', {}), '\n  kept \n')
  for (const value of ['', 'off', '0', 'false', 'NO', '  False  ']) {
    assert.equal(expandTemplate('{{if {{flag}}}}yes{{else}}no{{/if}}', { flag: value }), 'no')
  }
  assert.equal(expandTemplate('{{if false}}{{original}}{{/if}}{{original}}{{original}}', { original: 'A' }), 'A')
  assert.equal(expandTemplate('a{{newline}}{{TRIM}}{{newline}}b', {}), 'ab')
})

test('Pick is deterministic per seed and evaluates only the selected source argument', () => {
  const template = '{{pick::{{one}}::{{two}}::{{three}}}}'
  function pick(seed: string) {
    const names: string[] = []
    const picked = expandTemplate(template, {}, undefined, undefined, {
      seed,
      resolve(name) {
        names.push(name)
        return name
      },
    })
    assert.deepEqual(names, [picked])
    return picked
  }
  assert.equal(pick('first'), pick('first'))
  const seen = new Set(Array.from({ length: 40 }, (_, i) => pick(String(i))))
  assert.deepEqual(seen, new Set(['one', 'two', 'three']))
})

test('Nested custom macro arguments preserve defaults, lexical boundaries, and one-pass resolution', () => {
  const seen: string[] = []
  const result = expandTemplate(
    '{{wrap::{{char}}::{{LastUserMessage}}::{{test.inner::a::b}}}}',
    { char: '{{user}}' },
    undefined,
    undefined,
    {
      history,
      resolve(name, args) {
        assert.ok(Object.isFrozen(args))
        seen.push(name)
        if (name === 'test.inner') return args.join('::')
        return args.join('|')
      },
    },
  )
  assert.equal(result, '{{user}}|{{outlet::private}}::{{char}}|a::b')
  assert.deepEqual(seen, ['test.inner', 'wrap'])
})

test('Unsupported macros and malformed conditionals stay visible without executing invalid branches', () => {
  for (const text of [
    '{{if missing}}x{{else}}y{{/if}}',
    '{{if true}}{{char}}',
    '{{unknown::a}}',
    '{{if true}}a{{else}}b{{else}}c{{/if}}',
    '{{if {{missing}}}}A{{/if}}',
    '{{/if}}',
    '{{pick}}',
    '{{oops',
  ]) {
    const unsupported = new Set<string>()
    assert.equal(expandTemplate(text, { char: 'private' }, unsupported), text)
    assert.ok(unsupported.size > 0)
  }
})

test('Depth, intermediate work, and final output have explicit limits', () => {
  const expected = { code: 'PROMPT_EXPANSION_TOO_LARGE' }
  const tooDeep = `${'{{if true}}'.repeat(32)}ok${'{{/if}}'.repeat(32)}`
  assert.throws(() => expandTemplate(tooDeep, {}), expected)
  const many = `${'{{pick::'.repeat(32)}x${'}}'.repeat(32)}`
  assert.throws(() => expandTemplate(many, {}), expected)
  assert.throws(() => expandTemplate('{{char}}'.repeat(8), { char: 'a'.repeat(40000) }), expected)
  assert.throws(
    () =>
      expandTemplate(`{{discard${'::{{char}}'.repeat(30)}}}`, { char: 'a'.repeat(40000) }, undefined, undefined, {
        resolve: () => '',
      }),
    expected,
  )
  assert.throws(
    () => expandTemplate('{{custom}}', {}, undefined, undefined, { resolve: () => 'a'.repeat(250001) }),
    expected,
  )
})
