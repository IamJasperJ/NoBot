import assert from 'node:assert/strict'
import { test } from 'node:test'
import { serverOptions } from '../scripts/options.ts'

test('The server defaults to local access and only accepts explicit startup options', () => {
  const defaults = serverOptions([])!
  assert.equal(defaults.host, '127.0.0.1')
  assert.equal(defaults.port, 3210)
  assert.deepEqual(defaults.origins, [])
  assert.equal(serverOptions(['--help']), undefined)
  assert.equal(serverOptions(['--port', '0'])!.port, 0)
  for (const invalid of ['', '0x10', '1e2', '2.5', '65536']) {
    assert.throws(() => serverOptions(['--port', invalid]), { code: 'INVALID_SERVER_PORT' })
  }
  for (const args of [['--data-dir', ''], ['--plugin-dir'], ['--model', 'other'], ['--password', 'private']]) {
    assert.throws(() => serverOptions(args), { code: 'INVALID_SERVER_OPTIONS' })
  }
  const options = serverOptions([
    '--data-dir',
    'db',
    '--plugin-dir',
    'ext',
    '--import-domains=',
    '--import-fake-ip-cidr',
    '198.18.0.0/15',
  ])!
  assert.equal(options.dataDir, 'db')
  assert.equal(options.pluginDir, 'ext')
  assert.deepEqual(options.imports, { domains: '', fakeIpCidr: '198.18.0.0/15' })
})

test('Remote listening requires a trusted origin and never uses a shared password', () => {
  const remote = ['--host', '0.0.0.0', '--origin', 'https://nobot.example.org']
  assert.throws(() => serverOptions([...remote, '--dev']), { code: 'REMOTE_ACCESS_CONFIG_REQUIRED' })
  assert.throws(() => serverOptions(['--host', '0.0.0.0']), { code: 'REMOTE_ACCESS_CONFIG_REQUIRED' })
  assert.throws(() => serverOptions([...remote, '--password-file', 'unused']), { code: 'INVALID_SERVER_OPTIONS' })
  for (const origin of ['bad', 'file:///tmp', 'https://user:secret@example.org', 'https://example.org/private']) {
    assert.throws(() => serverOptions(['--origin', origin]), { code: 'INVALID_SERVER_ORIGIN' })
  }
  assert.deepEqual(serverOptions(remote)!.origins, ['https://nobot.example.org'])
  assert.deepEqual(
    serverOptions([...remote, '--origin', 'https://alt.example.org/', '--origin', 'https://NOBOT.example.org'])!
      .origins,
    ['https://nobot.example.org', 'https://alt.example.org'],
  )
  for (const invalid of ['http://nobot.example.org', 'https://*.example.org', 'https://other.example.org/path'])
    assert.throws(() => serverOptions([...remote, '--origin', invalid]), { code: 'INVALID_SERVER_ORIGIN' })
})
