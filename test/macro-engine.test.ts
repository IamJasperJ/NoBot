import assert from 'node:assert/strict'
import { test } from 'node:test'
import { expandTemplate, hasMacros, type MacroOptions, splitTemplate } from '../src/macros/engine.ts'

function run(text: string, options: MacroOptions = {}) {
  return expandTemplate(text, { char: 'Mia', user: 'Lin' }, undefined, undefined, options)
}

test('The parser separates inline and scoped macros without evaluating skipped content', () => {
  const source = 'a{{if true}}yes{{else}}{{skipped}}{{/if}}<user>z'
  assert.deepEqual(splitTemplate(source), [
    'a',
    { macro: '{{if true}}yes{{else}}{{skipped}}{{/if}}' },
    { macro: '<user>' },
    'z',
  ])
  assert.equal(hasMacros('<status>A</status>'), false)
  assert.equal(run('{{if true::{{if false}}never{{else}}yes{{/if}}{{else}}no}}'), 'yes')
  assert.equal(run('{{if false::{{if false}}never{{else}}yes{{/if}}{{else}}no}}'), 'no')
  assert.equal(run('{{//}} {{// hi}} {{char}} {{///}}'), '')
  assert.equal(run('{{if true}}{{//}}{{else}}{{///}}yes{{else}}no{{/if}}'), 'yes')

  assert.equal(hasMacros('<bOt>'), true)
  const fail = () => assert.fail('unselected expression ran')
  assert.equal(run(source, { resolve: fail }), 'ayesLinz')
  assert.equal(run('{{if::false::{{skipped}}{{else}}yes}}', { resolve: fail }), 'yes')
  assert.equal(
    run('{{comment::{{skipped}}}}{{//}}comment {{skipped}}{{///}}{{comment}}...{{/comment}}', { resolve: fail }),
    '',
  )
  assert.equal(run('{{trim}} \n  {{USER}} \n {{/trim}}|{{#trim}}  {{char}}  {{/trim}}'), 'Lin|  Mia  ')
  assert.equal(run('{{reverse}}  {{uSer}}💬   {{/reverse}}'), '💬niL')
  assert.equal(run('{{sPaCe::2}}x{{newline 2}}{{reverse: abc}}{{space::0}}'), '  x\n\ncba')
})

test('Cached syntax never caches expanded values or turns their text into source', () => {
  const template = '{{greeting::1}} {{char}} {{greeting}}'
  const resolve = (char: string) =>
    expandTemplate(template, { char, greeting: (args) => (args.length ? `{{char}}::${args[0]}` : char) })
  assert.equal(resolve('A'), '{{char}}::1 A A')
  assert.equal(resolve('B'), '{{char}}::1 B B')
  const missing = new Set<string>()
  assert.equal(expandTemplate('{{greeting::999}}', { greeting: () => undefined }, missing), '{{greeting::999}}')
  assert.deepEqual([...missing], ['greeting'])
  const options = {
    history: [
      { role: 'user', text: '1' },
      { role: 'assistant', text: '2' },
    ],
  } as const
  assert.equal(run('{{lastMessageId}}:{{allChatRange}}', options), '1:0-1')
  assert.equal(run('{{lastMessageId}}:{{allChatRange}}'), ':')
})

test('Regular expressions escape only interpolations, and capture text never triggers a second parse', () => {
  const transformValue = (value: string) => `[${value}]`
  assert.equal(run('^{{reverse::{{user}}}}|{{char}}$', { transformValue }), '^[niL]|[Mia]$')
  assert.deepEqual(splitTemplate('$<char> {{user}}'), ['$<char> ', { macro: '{{user}}' }])
  assert.equal(
    run('{{if user}}$<user> {{char}}{{/if}}', { literal: (text) => text.replaceAll('$<user>', 'Capture') }),
    'Capture Mia',
  )
  const literal = (value: string) => value.replaceAll('$1', '{{char}}')
  assert.equal(run('P$1', { literal }), 'P{{char}}')
  assert.equal(run('{{if user}}$1{{else}}$2{{/if}}', { literal }), '{{char}}')
  assert.equal(expandTemplate('{{user}}$1', { user: '$1' }, undefined, undefined, { literal }), '$1{{char}}')
})

test('Scoped assignment accepts literal arguments and evaluates only the chosen shorthand branch', () => {
  const entries = new Map<string, string>([['Mood', 'happy']])
  const options: MacroOptions = {
    block: 'main',
    variables: {
      resolve(name, args, _block, writable) {
        if (name === 'getvar') return entries.get(args[0]!) ?? ''
        if (name === 'setvar' && writable) {
          entries.set(args[0]!, args[1]!)
          return ''
        }
      },
    },
  }
  assert.equal(
    run(
      '{{if .Mood == happy}}{{setvar::title}}  {{char}}: {{.Mood}}  {{/setvar}}{{else}}{{.Mood = sad}}{{/if}}{{.title}}',
      options,
    ),
    'Mia: happy',
  )
  assert.equal(run('{{#setvar::title}}  {{char}}  {{/setvar}}{{.title}}', options), '  Mia  ')
  assert.equal(run('{{.result = {{reverse::{{char}}}}}}{{.result}}', options), 'aiM')
  assert.equal(run('{{.result = {{unknown}}}}', options), '{{.result = {{unknown}}}}')
  assert.equal(entries.get('result'), 'aiM')
  assert.equal(entries.get('Mood'), 'happy')
  assert.equal(run('{{setvar::title::{{.Mood = sad}}}}', options), '{{setvar::title::{{.Mood = sad}}}}')
  assert.equal(entries.get('Mood'), 'happy')
})

test('Pick is stable per source and seed, random and roll use the supplied turn seed', () => {
  const seed = 'one-chat'
  const random = new Set<string>()
  const pick = new Set<string>()
  for (let i = 0; i < 40; i++) {
    const options = { seed, randomSeed: String(i) }
    const input = '{{random: red,green,blue}}/{{roll::2d6+4}}'
    const result = run(input, options)
    assert.equal(run(input, options), result)
    assert.match(result, /^(red|blue|green)\/([6-9]|1[0-6])$/)
    random.add(result)
    pick.add(run('{{pick a,b,c}}', options))
  }
  assert.ok(random.size > 3)
  assert.equal(pick.size, 1)
  assert.equal(run(String.raw`{{random a\,b}}`), 'a,b')
  assert.equal(run('{{roll 1d1-2}}|{{roll: 1}}|{{roll::d1}}'), '-1|1|1')
})

test('Date macros use the provided timestamp, local formats and explicit UTC offsets', () => {
  const now = new Date(2026, 1, 3, 14, 5, 6, 7).getTime()
  assert.equal(run('{{isoDate}} {{isoTime}} {{weekday}}', { now }), '2026-02-03 14:05 Tuesday')
  assert.equal(run('{{date}} {{weekday}}', { now, locale: 'zh' }), '2026年2月3日 星期二')
  assert.equal(run('{{datetimeformat::YYYY/MM/DD [at] HH:mm:ss.SSS}}', { now }), '2026/02/03 at 14:05:06.007')
  assert.equal(run('{{time UTC-8}}', { now: 0 }), '16:00')
  assert.equal(run('{{timeDiff::2020-01-01::2020-01-04}}'), '3 days ago')
  assert.equal(run('{{time}}'), '{{time}}')
})

test('Large expansions, oversized captures and expensive roll expressions are rejected consistently', () => {
  const expected = { code: 'PROMPT_EXPANSION_TOO_LARGE' }
  assert.throws(() => run('{{space::1000000000}}'), expected)
  assert.throws(() => run('{{roll::50000d6}}'), expected)
  assert.throws(() => run('a', { literal: () => 'x'.repeat(250001) }), expected)
  const nested = `${'{{reverse::'.repeat(16)}hello${'}}'.repeat(16)}`
  assert.equal(run(nested), 'hello')
  assert.throws(() => run(`{{if true}}${nested}{{/if}}`), expected)
})
