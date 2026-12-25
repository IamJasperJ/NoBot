import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { OAuthCredential } from '@earendil-works/pi-ai'

test('Concurrent OAuth refreshes share one request and logout restores the original API settings', async (t) => {
  // Set the test data directory before importing the credentials module to protect local credentials.
  const dataDir = await mkdtemp(join(tmpdir(), 'nobot-auth-test-'))
  const settings = {
    NOBOT_DATA_DIR: dataDir,
    OPENAI_API_KEY: 'fixture-key',
    OPENAI_BASE_URL: 'https://example.invalid/v1',
  }
  const original = { ...process.env }
  Object.assign(process.env, settings)
  t.after(async () => {
    for (const key of Object.keys(settings)) {
      if (original[key] === undefined) delete process.env[key]
      else process.env[key] = original[key]
    }
    await rm(dataDir, { recursive: true, force: true })
  })

  const { authDatabasePath, credentials, getDeviceId } = await import('../src/providers/credentials.ts')
  assert.equal(authDatabasePath, join(dataDir, 'auth.sqlite'))
  const { models, providerConfig } = await import('../src/providers/models.ts')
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
