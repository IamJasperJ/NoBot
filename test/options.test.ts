import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { serverOptions } from '../scripts/options.ts'

test('The server defaults to local access and only accepts explicit startup options', () => {
  const defaults = serverOptions([])!
  assert.equal(defaults.host, '127.0.0.1')
  assert.equal(defaults.port, 3210)
  assert.equal(defaults.access.password, undefined)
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

test('Remote listening requires a trusted origin and a readable single-line password file', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'nobot-start-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const file = join(root, 'password')
  const remote = ['--host', '0.0.0.0', '--origin', 'https://nobot.example.org']
  const flags = [...remote, '--password-file', file]
  assert.throws(() => serverOptions(remote), { code: 'REMOTE_ACCESS_CONFIG_REQUIRED' })
  assert.throws(() => serverOptions(['--origin', remote[3]!]), { code: 'REMOTE_PASSWORD_REQUIRED' })
  assert.throws(() => serverOptions(flags), { code: 'INVALID_PASSWORD_FILE' })
  for (const value of ['', '  ', 'one\ntwo', 'x'.repeat(1025)]) {
    writeFileSync(file, value)
    assert.throws(() => serverOptions(flags), { code: 'INVALID_PASSWORD_FILE' })
  }
  writeFileSync(file, 'test password\r\n')
  assert.throws(() => serverOptions([...flags, '--dev']), { code: 'REMOTE_ACCESS_CONFIG_REQUIRED' })
  assert.throws(() => serverOptions(['--host', '0.0.0.0', '--password-file', file]), {
    code: 'REMOTE_ACCESS_CONFIG_REQUIRED',
  })
  for (const origin of ['bad', 'file:///tmp', 'https://user:secret@example.org', 'https://example.org/private']) {
    assert.throws(() => serverOptions(['--origin', origin]), { code: 'INVALID_SERVER_ORIGIN' })
  }
  assert.deepEqual(serverOptions(flags)!.access, { origin: 'https://nobot.example.org', password: 'test password' })
})
