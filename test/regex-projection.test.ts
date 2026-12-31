import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { type TestContext, test } from 'node:test'
import type { RegexRule } from '../shared/regex.ts'
import { ChatStore } from '../src/chats/store.ts'
import { translator } from '../src/i18n/index.ts'
import { importPreset } from '../src/prompt/import.ts'
import { finish, runSteps } from '../src/prompt/work.ts'
import { createProjection } from '../src/regex/project.ts'
import { ChatSession } from '../src/runtime/session.ts'
import { createWorkspace } from '../src/server/workspace.ts'

const rule: RegexRule = {
  name: 'Number',
  scope: 'display',
  role: 'assistant',
  flags: 'g',
  pattern: 'abc',
  replacement: 'seen',
  priority: 1,
  enabled: true,
}
const line = { role: 'assistant' as const, text: 'abc', depth: 0 }
function setup(t: TestContext, name: string) {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  t.after(() => store.close())
  const actor = store.characters.create({ name })
  const chat = store.start(1, { actors: [actor.id], muted: [] }, {}, 'abc')
  return { store, chat, actor }
}

test('Concurrent worker jobs isolate macro state, literal captures, active speakers and private variables', async (t) => {
  const results = await Promise.all(
    ['One', 'Two'].map(async (name) => {
      const { store, actor, chat } = setup(t, name)
      const current = store.variables.updateMany(chat, [
        { characterId: null, name: 'pub', value: `${name}-public` },
        { characterId: actor.id, name: 'secret', value: `${name}-private` },
      ])
      const docs = store.variables.documents
      docs.update(current, 'world', docs.read(current, 'world').token, { name: 'sky', value: `${name}-world` })
      const render = store.macros(current).regex
      const replacement = '{{char}}/{{getvar::pub}}/{{getworldvar::sky}}/{{reverse::$1}}/{{lastMessageId}}'
      const project = createProjection([{ ...rule, pattern: '(abc)', replacement }], render)
      const signal = new AbortController().signal
      const { text } = (await runSteps(project([line]), signal))[0]!
      assert.doesNotMatch(JSON.stringify(render.snapshot!(new Set()).variables.entries), /private/)
      assert.equal(text, finish(project([line]))[0]!.text)
      return text
    }),
  )
  assert.deepEqual(results, ['One/One-public/One-world/cba/0', 'Two/Two-public/Two-world/cba/0'])
})

test('Only static results are memoized with account, depth, role, speaker and rule identity', async (t) => {
  const { store, chat } = setup(t, 'One')
  const other = setup(t, 'Two')
  const { regex } = store.macros(chat)
  const preset = importPreset({
    main_prompt: 'Test',
    extensions: {
      regex_scripts: [
        {
          scriptName: 'Version',
          placement: [2],
          findRegex: 'abc',
          replaceString: 'shown',
          maxDepth: 1,
          markdownOnly: true,
        },
      ],
    },
  }).preset
  const p = store.prompts.create(preset)
  const target = store.start(1, { actors: [], muted: [] }, { promptPreset: p.id })
  const rules = store.regex.display(target).active
  const run = createProjection(rules, regex)
  const signal = new AbortController().signal
  assert.equal((await runSteps(run([line]), signal))[0]?.text, 'shown')
  assert.equal(run([{ ...line, depth: 1 }]).next().done, true)
  assert.equal(run([{ ...line, speakerId: 'other' }]).next().done, false)
  assert.equal(run([{ ...line, role: 'user' }]).next().done, false)
  assert.equal(createProjection(rules, other.store.macros(other.chat).regex)([line]).next().done, false)
  assert.equal((await runSteps(run([{ ...line, depth: 2 }]), signal))[0]?.text, 'abc')
  assert.equal((await runSteps(createProjection([rule], regex)([line]), signal))[0]?.text, 'seen')
  const dynamic = createProjection([{ ...rule, replacement: '{{char}}' }], regex)
  await runSteps(dynamic([line]), signal)
  assert.equal(dynamic([line]).next().done, false)
})

test('A slow rule is isolated to its row, the worker recovers and prompt errors identify the exact source', async (t) => {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  const app = createWorkspace(store)
  t.after(() => app.close())
  const slow = { ...rule, name: 'Slow rule', pattern: '^(a+)+$' }
  const chat = store.start(
    1,
    { actors: [], muted: [] },
    {},
    null,
    ['abc', `${'a'.repeat(90)}!`, 'abc'].map((text, i) => ({ role: 'assistant', text, timestamp: i })),
  )
  store.regex.change(chat, 0, undefined, rule)
  store.regex.change(chat, 1, undefined, slow)
  const path = `http://localhost/api/worlds/1/chats/${chat.id}`
  const pending = app.app.request(path)
  const result = await pending
  const { messages } = (await result.json()) as { messages: ReturnType<typeof store.timeline.page> }
  assert.equal(messages[0]!.displayContent, 'seen')
  assert.equal(messages[1]!.displayRule!.name, slow.name)
  assert.equal(messages[1]!.displayRule!.code, 'REGEX_TIMEOUT')
  assert.equal(messages[1]!.displayContent, undefined)
  assert.equal(messages[2]!.displayContent, 'seen')
  store.regex.change(chat, 2, undefined, { ...slow, scope: 'context' })
  const session = new ChatSession(store, chat, null, 'visible')
  const operation = { type: 'ask' as const, text: 'Go' }
  await assert.rejects(session.previewAsync('compatible/demo', operation), (e: Error) => {
    assert.match(translator(() => 'en')(e), /Chat rules · Slow rule/)
    assert.match(translator(() => 'zh')(e), /会话规则 · Slow rule/)
    return true
  })
  assert.equal(store.cursor(chat.id).revision, chat.revision)
  store.regex.setPaused(chat, 3, true)
  assert.ok((await session.previewAsync('compatible/demo', operation)).messages.length > 0)
})

test('Cancelling queued and running projections never delivers a stale result to the next caller', async () => {
  const project = createProjection([rule])
  const controllers = [new AbortController(), new AbortController(), new AbortController()]
  const tasks = controllers.map(({ signal }, i) => runSteps(project([{ ...line, text: `abc${i}` }]), signal))
  controllers[1]!.abort()
  controllers[0]!.abort()
  await Promise.all(tasks.slice(0, 2).map((p) => assert.rejects(p, { name: 'AbortError' })))
  assert.equal((await tasks[2])?.[0]?.text, 'seen2')
})

test('Repeated timeouts do not label later display rows, consume their expansion budget or enter the cache', async (t) => {
  const { store, chat } = setup(t, 'Guide')
  const slow = { ...rule, name: 'Slow rule', pattern: '^(a+)+$' }
  const input = { ...line, text: `${'a'.repeat(90)}!` }
  const project = createProjection([rule, slow], store.macros(chat).regex, true)
  const result = await runSteps(project([input, input, line]), new AbortController().signal)
  assert.deepEqual(
    result.map((r) => r.error?.code),
    ['REGEX_TIMEOUT', 'REGEX_TIMEOUT', undefined],
  )
  assert.equal(result[2]?.text, 'seen')
  assert.equal(project([input]).next().done, false)
  assert.equal(project([line]).next().done, true)
})

test('A rejected expansion only affects its own row and an unmatched role never compiles a broken macro', () => {
  const budget = { remaining: 1 }
  const project = createProjection([rule], undefined, true, budget)
  const result = finish(project([{ ...line, text: 'abcabc' }, line]))
  assert.equal(result[0]?.error?.code, 'REGEX_OUTPUT_LIMIT')
  assert.deepEqual(result[1], { text: 'seen', growth: 1 })
  assert.equal(budget.remaining, 0)
  const invalid = { ...rule, replacement: '{{unknown}}', name: 'Invalid' }
  const mixed = finish(createProjection([invalid], undefined, true)([line, { role: 'user', text: 'ok' }]))
  assert.equal(mixed[0]?.error?.name, 'Invalid')
  assert.deepEqual(mixed[1], { text: 'ok', growth: 0 })
  const prompt = createProjection([{ ...invalid, scope: 'context' }])
  assert.throws(() => finish(prompt([line, { role: 'user', text: 'ok' }])), { code: 'REGEX_MACRO' })
})
