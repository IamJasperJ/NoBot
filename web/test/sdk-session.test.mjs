import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createSession } from '../../src/plugins/sdk/session.js'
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
