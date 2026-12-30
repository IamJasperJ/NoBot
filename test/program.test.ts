import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { type TestContext, test } from 'node:test'
import type { DataPermission } from '../shared/plugins.ts'
import { ChatStore } from '../src/chats/store.ts'
import { executeProgram, type Program } from '../src/play/program.ts'
import { prepareProgram } from '../src/play/program-plan.ts'

function setup(t: TestContext) {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  t.after(() => store.close())
  const actor = store.characters.create({ name: 'Guide' })
  const chat = store.start(1, { actors: [actor.id], muted: [] }, {}, null)
  const current = () => store.cursor(chat.id, chat.worldId)
  function run(plan: Program, permissions?: ReadonlySet<DataPermission>) {
    const remove = store.hooks.registerProgram('sample', () => plan)
    try {
      return executeProgram(store, current(), { name: 'sample', source: 'action' }, '', permissions)
    } finally {
      remove()
    }
  }
  return { chat, store, current, run }
}
const readOnly = new Set<DataPermission>(['commands.write', 'messages.read', 'variables.read'])
const always = { left: '1', rule: 'truthy' } as const
const write = { type: 'write', key: 'points', text: '1', add: true } as const
const line = { type: 'line', kind: 'player', text: 'Hello' } as const
const value = { type: 'value', text: 'done' } as const

test('All nested operations require permission before any branch runs', (t) => {
  const { run, chat, current } = setup(t)
  for (const item of [write, line, { type: 'clearPrompts' } as const]) {
    assert.throws(() => run([{ type: 'branch', condition: always, body: [value], otherwise: [item] }], readOnly), {
      code: 'PLUGIN_ACCESS_DENIED',
    })
  }
  assert.throws(() => run([{ type: 'repeat', count: '0', body: [{ type: 'generate' }] }]), {
    code: 'INVALID_COMMAND_SEQUENCE',
  })
  assert.throws(() => run([{ type: 'break' }]), { code: 'INVALID_COMMAND_SEQUENCE' })
  assert.throws(() => run([{ type: 'define', key: 'unused', parameters: {}, body: [write] }, { type: 'generate' }]), {
    code: 'INVALID_COMMAND_SEQUENCE',
  })
  assert.deepEqual(current(), chat)
})

test('All repeats share one execution budget; writes and emitted changes roll back on late failure', (t) => {
  const { run, chat, current, store } = setup(t)
  const unbounded: Program = [
    { type: 'while', condition: always, body: [write] },
    { type: 'repeat', count: '100', body: [{ type: 'repeat', count: '100', body: [value] }] },
    { type: 'repeat', count: '33', body: [line] },
    { type: 'repeat', count: '101', body: [value] },
    { type: 'repeat', count: '100', body: [{ type: 'value', text: 'x'.repeat(12000) }] },
  ]
  for (const item of unbounded) {
    assert.throws(() => run([write, line, item]), { code: 'COMMAND_BUDGET_EXCEEDED' })
    assert.deepEqual(current(), chat)
    assert.equal(store.timeline.page(current()).length, 0)
    assert.deepEqual(store.variables.read(current()).entries, [])
  }
  const call = { type: 'call', key: 'loop', arguments: {} } as const
  assert.throws(() => run([{ type: 'define', key: 'loop', parameters: {}, body: [call] }, call]), {
    code: 'COMMAND_BUDGET_EXCEEDED',
  })
  assert.throws(() => run([line, { type: 'calculate', operator: 'divide', values: ['1', '0'] }]), {
    code: 'INVALID_COMMAND_SEQUENCE',
  })
  assert.deepEqual(current(), chat)
})

test('Variable loops coalesce updates per branch anchor and see their own changes', (t) => {
  const { run, store, current } = setup(t)
  const saves = t.mock.method(store.variables, 'updateMany')
  const macros = t.mock.method(store, 'macros')
  const result = run([
    { type: 'write', key: 'points', text: '0' },
    { type: 'while', condition: { left: 'points', rule: 'below', right: '99' }, body: [write] },
    { type: 'line', kind: 'player', text: 'Points {{getvar::points}}' },
    { type: 'read', key: 'points' },
  ])
  assert.equal(result.type, 'completed')
  if (result.type === 'completed') assert.equal(result.result, '99')
  assert.equal(saves.mock.callCount(), 1)
  assert.equal(saves.mock.calls[0]!.arguments[1].length, 1)
  assert.equal(store.timeline.page(current())[0]!.content, 'Points 99')
  const previous = current()
  const before = macros.mock.callCount()
  const counted = run([
    { type: 'repeat', count: '100', body: [{ type: 'value', text: '{{iteration}}-{{getvar::points}}' }] },
  ])
  assert.equal(counted.type === 'completed' && counted.result, '99-99')
  assert.equal(macros.mock.callCount() - before, 1)
  const conditional = run([{ type: 'branch', condition: always, body: [value], otherwise: [line] }])
  assert.equal(conditional.type, 'completed')
  assert.deepEqual(current(), previous)
})

test('Input size and depth are validated before schema recursion', () => {
  let block: unknown[] = [value]
  for (let i = 0; i < 10000; i++) block = [{ type: 'repeat', count: '1', body: block }]
  for (const input of [
    block,
    [{ type: 'branch', condition: always, body: [value], otherwise: [{ type: 'bad' }] }],
    [{ type: 'repeat', count: '2', body: Array(32).fill(value) }],
  ]) {
    assert.throws(() => prepareProgram(input), { code: 'INVALID_COMMAND_SEQUENCE' })
  }
})
