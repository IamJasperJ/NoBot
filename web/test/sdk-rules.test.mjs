import assert from 'node:assert/strict'
import { test } from 'node:test'
import { regexApi } from '../../src/plugins/sdk/regex.js'
import { variableApi } from '../../src/plugins/sdk/variables.js'

test('Scoped rules preserve metadata, distinguish same-name actors and reject stale updates', async () => {
  const rule = {
    id: '1',
    index: 0,
    pattern: 'x',
    name: 'y',
    replacement: 'z',
    placements: [2, 5],
    sources: ['assistant'],
    destination: { display: true, prompt: false },
    trimStrings: ['!'],
    enabled: false,
  }
  const card = { name: 'A', characterId: 'actor', fingerprint: 'v1', rules: [rule] }
  const snapshot = {
    characterRegex: { cards: [card, { ...card, characterId: 'other' }], revision: 1 },
    globalRegex: { rules: [], revision: 0 },
    regex: { preset: { name: 'Example', rules: [rule] } },
  }
  let change
  const api = regexApi({
    read: (k) => snapshot[k],
    can: () => true,
    write: (k, v) => {
      change = { k, v }
    },
  })
  assert.throws(() => api.getTavernRegexes({ type: 'character', name: 'A' }), /single character/)
  assert.deepEqual(
    api.getTavernRegexes({ type: 'all' }).map((r) => [r.scope, r.characterId]),
    [
      ['preset', undefined],
      ['character', 'actor'],
      ['character', 'other'],
    ],
  )
  const option = { type: 'character', name: 'actor' }
  const rules = api.getTavernRegexes(option)
  assert.equal(rules[0].source.world_info, true)
  rules[0].trim_strings.push('extra')
  assert.deepEqual(rule.trimStrings, ['!'])
  await assert.rejects(api.replaceTavernRegexes(rules, option), /switches/)
  await api.updateTavernRegexesWith((rs) => rs.map((r) => ({ ...r, enabled: true })), option)
  assert.deepEqual(change, { k: 'characterRegex', v: { id: 'actor', revision: 1, fingerprint: 'v1', enabled: [0] } })
  await assert.rejects(
    api.updateTavernRegexesWith(
      (rs) => {
        snapshot.globalRegex = { rules: [], revision: 1 }
        return rs
      },
      { type: 'global' },
    ),
    /changed/,
  )
})
test('Variable paths use the same revision-protected scope and reject sparse or unsafe keys', () => {
  const doc = { values: { 'a.b': 1, profile: { items: [] } } }
  const api = variableApi({ read: () => doc, can: (k) => k === 'variables.write', write: async () => {} })
  api.setVariable('profile.items[0].score', 2)
  assert.equal(api.getVariable('profile.items[0].score'), 2)
  assert.equal(api.getVariable('a.b'), 1)
  assert.throws(() => api.setVariable('profile.items[9000]', 1), /index/)
  assert.throws(() => api.setVariable('profile.__proto__.value', 1), /path/)
  assert.throws(() => api.setVariable('a', 1, { type: 'global' }), /write/)
})
