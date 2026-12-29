import assert from 'node:assert/strict'
import { test } from 'node:test'
import { pluginManifest } from '../shared/plugins.ts'
import { pluginRequest } from '../src/plugins/sandbox/network.ts'
import { validateEndpoint } from '../src/providers/network.ts'

test('An HTTP image endpoint receives the bound key for discovery and generation only on its configured origin', async (t) => {
  const base = 'http://images.example.org/v1'
  const manifest = pluginManifest.parse({
    apiVersion: 1,
    id: 'studio',
    name: 'Studio',
    version: '1',
    settings: [
      { key: 'url', type: 'text', label: 'URL', default: base },
      { key: 'key', type: 'secret', label: 'Key', urlKey: 'url', allowHttp: true },
    ],
  })
  const seen: unknown[] = []
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    seen.push([url, init.method, new Headers(init.headers).get('authorization'), init.redirect])
    return Response.json({})
  })
  const context = { config: { url: base }, secret: () => 'test-key' }
  const send = (url: string, body?: string) =>
    pluginRequest(manifest, context, true, { key: 'key', url, body }, new AbortController().signal)
  await send(`${base}/models`)
  await send(`${base}/images/generations`, '{}')
  await assert.rejects(send('http://other.example.org/v1/models'))
  await assert.rejects(send('https://images.example.org/v1/models'))
  const field = manifest.settings[1]!
  assert.equal(field.type, 'secret')
  delete field.allowHttp
  await assert.rejects(send(`${base}/models`))
  assert.deepEqual(seen, [
    [`${base}/models`, 'GET', 'Bearer test-key', 'error'],
    [`${base}/images/generations`, 'POST', 'Bearer test-key', 'error'],
  ])
  validateEndpoint(base, true, true)
  assert.throws(() => validateEndpoint(base, true))
  assert.throws(() => validateEndpoint('http://127.0.0.1', true, true))
})
