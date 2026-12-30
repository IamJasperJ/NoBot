import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createSession } from '../../src/plugins/sdk/session.js'
import { startDialogue } from '../../src/plugins/sdk/turn.js'
import { variableApi } from '../../src/plugins/sdk/variables.js'

test('Declining a queued operation invalidates dependent changes but later operations can proceed', async () => {
  let revision = 1
  let changes = 0
  let values = {}
  const errors = []
  const session = createSession({
    onState(cb) {
      cb({ revision, mode: 'live', permissions: ['variables.read', 'variables.write'] })
    },
    ready(error) {
      errors.push(error)
    },
    async data(op, args, at) {
      assert.equal(at, revision)
      if (op === 'variables.write') {
        if (!changes++) throw Error('Cancelled')
        values = args.values
        revision++
      }
      return { revision, result: { values } }
    },
  })
  await session.initialize()
  const api = variableApi(session)
  api.replaceVariables({ a: 1 })
  api.replaceVariables({ a: 2 })
  assert.deepEqual(api.getVariables(), { a: 2 })
  await assert.rejects(session.flush(), /Cancelled/)
  assert.deepEqual(api.getVariables(), {})
  assert.deepEqual(errors, ['Cancelled'])
  assert.equal(changes, 1)
  api.replaceVariables({ a: 3 })
  await session.flush()
  assert.deepEqual(api.getVariables(), { a: 3 })
  assert.deepEqual(values, { a: 3 })
})
test('Binding a different preset at the same revision updates observers without reloading chat text', async () => {
  const calls = []
  let publish
  let name = 'One'
  const current = { revision: 1, contentRevision: 1, mode: 'live', permissions: ['preset.read', 'messages.read'] }
  const session = createSession({
    onState(fn) {
      publish = fn
    },
    async data(op, _args, revision) {
      calls.push(op)
      return { revision, result: op === 'preset.read' ? { name } : [] }
    },
  })
  const initialized = session.initialize()
  await publish({ ...current, presetRevision: 'one/1' })
  await initialized
  assert.equal(session.read('preset').name, 'One')
  name = 'Two'
  await publish({ ...current, presetRevision: 'two/1' })
  await session.flush()
  assert.equal(session.read('preset').name, 'Two')
  assert.deepEqual(calls, ['preset.read', 'messages.read', 'preset.read'])
})

test('A retry restores only visible dialogue and keeps prompt references separate from hidden floors', async () => {
  const history = {
    members: [],
    total: 8,
    start: 3,
    earlier: 'uha',
    messages: [
      { index: 3, id: 90, role: 'assistant', text: 'Before' },
      { index: 5, id: 92, role: 'user', text: 'Question' },
      { index: 7, id: 94, role: 'assistant', text: 'Reply' },
    ],
  }
  let receive, rows
  const host = {
    on() {},
    prompt: (fn) => {
      receive = fn
    },
  }
  const ctx = {
    draft: () => undefined,
    read: () => history,
    synchronize: async () => {},
    withDraft: (r, fn) => {
      rows = r
      return fn()
    },
  }
  const meta = { operation: { type: 'retry', mode: 'regenerate', id: 94 }, turn: 'turn', revision: 1, preview: true }
  startDialogue(ctx, host, () => ({}), { tavern_events: {}, eventEmit: async () => {} })
  await receive({ stage: 'context', activated: [], restored: { user: 'changed', assistant: 'projected' } }, meta)
  assert.equal(rows.length, 7)
  assert.match(rows[0].mes, /:0$/)
  assert.match(rows[2].mes, /:1$/)
  assert.deepEqual(
    rows.slice(3).map((r) => r.mes),
    ['projected', '', 'changed', ''],
  )
  for (const index of [1, 4, 6]) {
    assert.equal(rows[index].is_system, true)
    assert.equal(rows[index].id, undefined)
    assert.equal(rows[index].name, '')
    assert.equal(rows[index].mes, '')
  }
  assert.deepEqual(
    history.messages.map((r) => r.text),
    ['Before', 'Question', 'Reply'],
  )
})
