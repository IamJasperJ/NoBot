import './setup.ts'
import assert from 'node:assert/strict'
import { after, before, type TestContext } from 'node:test'
import { type FauxModelDefinition, fauxProvider } from '@earendil-works/pi-ai'
import { readProviderKey, setProviderKey } from '../src/providers/credentials.ts'
import { models } from '../src/providers/models.ts'

// Share the saved credential within this test file, but give each test its own response queue.
export function modelFixture(catalog: FauxModelDefinition[], apiKey = 'test-provider-key') {
  const provider = 'deepseek'
  const saved = readProviderKey(provider)
  before(() => setProviderKey(provider, { apiKey }))
  after(() => setProviderKey(provider, saved))

  return (t: TestContext) => {
    const original = models.getProvider(provider)
    assert.ok(original)
    const mock = fauxProvider({ provider, models: catalog })
    models.setProvider(mock.provider)
    t.after(() => models.setProvider(original))
    return mock
  }
}
