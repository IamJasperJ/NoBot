import './setup.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { OAuthCredential } from '@earendil-works/pi-ai'
import { credentials, getDeviceId } from '../src/providers/credentials.ts'
import { modelRequest, models, providerConfig, saveKey } from '../src/providers/models.ts'

test('Concurrent OAuth refreshes share one request and logout restores the original API settings', async (t) => {
  await saveKey('openai', { apiKey: 'fixture-key', baseUrl: 'https://example.invalid/v1' })
  t.after(() => saveKey('openai'))
  const oauth = models.getProvider('openai')?.auth.oauth
  assert.ok(oauth)
  assert.equal(getDeviceId(), getDeviceId())
  const expired: OAuthCredential = { type: 'oauth', access: 'old', refresh: 'fixture', expires: 0 }
  t.mock.method(oauth, 'login', async () => expired)
  const refresh = t.mock.method(oauth, 'refresh', async () => ({
    ...expired,
    access: 'new',
    expires: Date.now() + 3_600_000,
  }))

  await models.login('openai', 'oauth', { prompt: async () => '', notify: () => {} })
  const config = await providerConfig('openai')
  assert.equal(config.oauth, true)
  assert.equal(config.apiKey, undefined)
  assert.equal(config.baseUrl, undefined)
  assert.deepEqual(await credentials.list(), [{ providerId: 'openai', type: 'oauth' }])
  assert.equal(refresh.mock.callCount(), 0)

  const results = await Promise.all([models.getAuth('openai'), models.getAuth('openai')])
  assert.equal(refresh.mock.callCount(), 1)
  for (const result of results) assert.equal(result?.auth.apiKey, 'new')

  await models.logout('openai')
  assert.deepEqual(await credentials.list(), [])
  const restored = await providerConfig('openai')
  assert.equal(restored.oauth, false)
  assert.equal(restored.apiKey, 'fixture-key')
  assert.equal(restored.baseUrl, 'https://example.invalid/v1')
})

test('Removing a saved provider key never switches requests to inherited credentials', async (t) => {
  const { OPENAI_API_KEY: key, OPENAI_BASE_URL: url } = process.env
  process.env.OPENAI_API_KEY = 'unrelated-key'
  process.env.OPENAI_BASE_URL = 'https://unrelated.invalid/v1'
  t.after(() => {
    if (key === undefined) delete process.env.OPENAI_API_KEY
    else process.env.OPENAI_API_KEY = key
    if (url === undefined) delete process.env.OPENAI_BASE_URL
    else process.env.OPENAI_BASE_URL = url
  })
  await saveKey('openai', { apiKey: 'saved-key' })
  const saved = await providerConfig('openai')
  assert.equal(saved.source, 'local')
  assert.equal(saved.apiKey, 'saved-key')
  assert.equal(saved.baseUrl, undefined)
  await saveKey('openai')
  assert.equal((await providerConfig('openai')).source, 'none')
  await assert.rejects(modelRequest('openai/gpt-5.4-mini'), { code: 'MODEL_NOT_CONFIGURED' })
})
