import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { ChatStore } from '../src/chats/store.ts'
import { type ErrorCode, errors } from '../src/i18n/en.ts'
import { DomainError, translator } from '../src/i18n/index.ts'
import { ModelRequestError } from '../src/runtime/agent.ts'
import { logFailure, logListening } from '../src/runtime/log.ts'
import { createApp } from '../src/server/app.ts'

test('All domain codes have English diagnostics and matching translation placeholders', () => {
  const t = translator(() => 'zh')
  const english = translator(() => 'en')
  const fields = (s: string) => (s.match(/\{\w+\}/g) ?? []).sort()
  for (const code of Object.keys(errors) as ErrorCode[]) {
    const [key, message] = errors[code]
    const error = new DomainError(code)
    assert.match(code, /^[A-Z][A-Z0-9_]+$/)
    assert.doesNotMatch(message, /\p{Script=Han}/u)
    assert.equal(error.message, message)
    assert.equal(t(error), key)
    assert.equal(english(error), message)
    assert.deepEqual(fields(key), fields(message), code)
  }
  const missing = new DomainError('MODEL_NOT_FOUND', { name: 'example/one' })
  assert.equal(missing.message, 'Model example/one not found.')
  assert.equal(t(missing), '找不到模型 example/one。')
})

test('Each diagnostic is one JSON line with no credentials, provider text or substituted input', (t) => {
  const lines: string[] = []
  t.mock.method(console, 'info', (line: string) => lines.push(line))
  t.mock.method(console, 'error', (line: string) => lines.push(line))
  logListening('https://user:secret@example.org/path?secret=value')
  logFailure({ event: 'server.start_failed' }, Object.assign(new Error('secret'), { code: 'EADDRINUSE' }))
  logFailure({ event: 'oauth.login_failed' }, Object.assign(new Error('secret'), { code: 'secret' }))
  const context = { event: 'generation.failed', operation: 'ask', runId: randomUUID() } as const
  logFailure(context, new DomainError('MODEL_NOT_FOUND', { name: 'secret\n用户输入' }))
  const error = new ModelRequestError('secret\n供应商返回的错误')
  logFailure(context, error)
  assert.equal(error.message, 'The model request failed.')
  assert.equal(lines.length, 5)
  for (const line of lines) {
    assert.doesNotMatch(line, /secret|[\r\n]|\p{Script=Han}/u)
    const entry = JSON.parse(line)
    assert.equal(new Date(entry.timestamp).toISOString(), entry.timestamp)
    assert.equal(entry.level, entry.event === 'server.listening' ? 'info' : 'error')
    assert.match(entry.message, /^[A-Z].*\.$/)
  }
  assert.equal(JSON.parse(lines[0]!).origin, 'https://example.org')
  assert.deepEqual(
    lines.slice(1).map((line) => JSON.parse(line).code),
    ['EADDRINUSE', 'UNKNOWN_ERROR', 'MODEL_NOT_FOUND', 'MODEL_REQUEST_FAILED'],
  )
})

test('HTTP errors use the selected language while server logs use English and omit path parameters', async (t) => {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  const service = createApp(store)
  t.after(() => service.close())
  const lines: string[] = []
  t.mock.method(console, 'error', (line: string) => lines.push(line))
  const id = randomUUID()
  const request = () => service.app.request(`http://localhost/api/characters/${id}?test=secret`)
  for (const [language, expected] of [
    ['zh', '找不到角色卡。'],
    ['en', 'Character card not found.'],
  ] as const) {
    store.preferences.update({ language })
    const response = await request()
    assert.equal(response.status, 400)
    assert.deepEqual(await response.json(), { error: expected })
  }
  assert.equal(lines.length, 0)
  store.preferences.update({ language: 'zh' })
  t.mock.method(store.characters, 'get', () => {
    throw new TypeError('secret\n私有消息')
  })
  const failed = await request()
  assert.equal(failed.status, 500)
  assert.deepEqual(await failed.json(), { error: '服务暂时无法处理这个请求。' })
  assert.equal(lines.length, 1)
  assert.ok(!lines[0]!.includes(id))
  assert.doesNotMatch(lines[0]!, /secret|[\r\n]|\p{Script=Han}/u)
  const log = JSON.parse(lines[0]!)
  assert.equal(log.route, '/api/characters/:id')
  assert.equal(log.method, 'GET')
  assert.equal(log.event, 'http.request_failed')
  assert.equal(log.code, 'TYPE_ERROR')
  assert.equal(log.status, 500)
})

test('Invalid server configuration produces one actionable error on stderr and a nonzero exit code', () => {
  const result = spawnSync(process.execPath, ['scripts/server.ts'], {
    env: { ...process.env, NOBOT_PORT: 'invalid' },
    encoding: 'utf8',
    timeout: 10000,
  })
  assert.equal(result.status, 1)
  assert.equal(result.stdout, '')
  const entry = JSON.parse(result.stderr)
  assert.equal(entry.event, 'server.start_failed')
  assert.equal(entry.code, 'INVALID_SERVER_PORT')
  assert.match(entry.reason, /NOBOT_PORT.*65535/)
})
