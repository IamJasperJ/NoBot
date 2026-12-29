import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { ChatStore } from '../src/chats/store.ts'
import { createVault } from '../src/providers/credentials.ts'
import { createCatalog } from '../src/providers/models.ts'
import { createApp } from '../src/server/app.ts'
import { openLocalDatabase } from '../src/storage/database.ts'
import { accountsFixture, client, password, storage } from './accounts-fixture.ts'

test('The HTTP entry requires a session, guards host, origin and writes, and rejects stale tabs', async (t) => {
  const root = storage(t)
  const service = createApp({ root, pluginDir: join(root, 'extensions') })
  try {
    const a = client(service)
    await a.api('/health')
    for (const path of [
      '/bootstrap',
      '/resume',
      '/providers',
      '/worlds/1',
      '/plugins',
      '/admin/accounts',
      `/images/${'a'.repeat(64)}`,
    ])
      await a.api(path, 'GET', undefined, 401)
    assert.equal((await a.raw('/access', 'POST', {}, { 'x-nobot': '' })).status, 403)
    assert.equal((await a.raw('/access', 'GET', undefined, { origin: 'https://elsewhere.invalid' })).status, 403)
    assert.equal((await a.raw('/access', 'GET', undefined, { host: 'elsewhere.invalid' })).status, 403)
    assert.equal((await a.raw('/access', 'GET', undefined, { 'sec-fetch-site': 'cross-site' })).status, 403)
    const first = await a.initialize()
    assert.equal(first.session.account.admin, true)
    assert.ok(first.session.account.id)
    await a.api('/access/setup', 'POST', { username: 'other', password }, 409)
    await a.api('/providers/deepseek/key', 'PUT', { apiKey: 'private-example' })
    assert.doesNotMatch(JSON.stringify(await a.api('/providers')), /private-example/)
    const b = client(service)
    await b.api('/access', 'POST', { username: 'owner', password: 'wrong' }, 401)
    const login = await b.raw('/access', 'POST', { username: 'owner', password })
    assert.match(login.headers.get('set-cookie')!, /HttpOnly/i)
    assert.match(login.headers.get('set-cookie')!, /SameSite=Strict/i)
    assert.equal((await a.raw('/app-settings', 'PATCH', { temperature: 1 }, { 'x-nobot-session': '' })).status, 401)
    assert.equal((await a.raw('/resume', 'GET', undefined, { 'x-nobot-session': 'stale' })).status, 401)
    await a.api('/access', 'DELETE')
    await a.api('/bootstrap', 'GET', undefined, 401)
  } finally {
    await service.close()
  }
})

test('Only the initialized owner adopts the old root database and credentials across restarts', async (t) => {
  const root = storage(t)
  const vault = createVault(root)
  const old = new ChatStore(openLocalDatabase('nobot', root), createCatalog(vault))
  old.characters.create({ name: 'Existing' })
  await vault.setProviderKey('deepseek', { apiKey: 'private-owner-key' })
  old.close()
  await vault.close()
  const start = () => createApp({ root, pluginDir: join(root, 'empty') })
  const first = start()
  const owner = client(first)
  try {
    const access = await owner.api('/access')
    assert.deepEqual(access, { setup: true })
    await owner.initialize()
    assert.equal(existsSync(join(root, 'admin-setup-code')), false)
    assert.match(JSON.stringify(await owner.api('/characters')), /Existing/)
    assert.match(JSON.stringify(await owner.api('/providers')), /"source":"local"/)
    await owner.api('/admin/accounts', 'POST', { username: 'member', password }, 201)
  } finally {
    await first.close()
  }
  const restarted = start()
  try {
    const user = client(restarted)
    await user.signIn('member')
    assert.doesNotMatch(JSON.stringify(await user.api('/characters')), /Existing/)
    assert.doesNotMatch(JSON.stringify(await user.api('/providers')), /"source":"local"/)
    const primary = client(restarted)
    assert.equal((await primary.api('/access')).setup, false)
    const existing = await primary.raw('/characters', 'GET', undefined, { cookie: owner.cookie })
    assert.match(await existing.text(), /Existing/)
    const system = new DatabaseSync(join(root, 'system.sqlite'), { readOnly: true })
    const stored =
      JSON.stringify(system.prepare('SELECT * FROM accounts').all()) +
      JSON.stringify(system.prepare('SELECT * FROM sessions').all())
    assert.ok(!stored.includes(password) && !stored.includes(owner.cookie.split('=')[1]!))
    system.close()
    assert.ok(existsSync(join(root, 'users', user.session.account.id, 'nobot.sqlite')))
  } finally {
    await restarted.close()
  }
})

test('Single-use invitations are transactional and only the administrator can manage accounts', async (t) => {
  const { service, admin, member, other } = await accountsFixture(t)
  try {
    await member.api('/admin/accounts', 'GET', undefined, 403)
    await member.api('/admin/invitations', 'POST', {}, 403)
    await member.api('/admin/models', 'GET', undefined, 403)
    await member.api(`/admin/accounts/${admin.session.account.id}`, 'PATCH', { disabled: true }, 403)
    await admin.api(`/admin/accounts/${admin.session.account.id}`, 'PATCH', { disabled: true }, 400)
    const invitation = await admin.api('/admin/invitations', 'POST', {}, 201)
    const directory = await admin.api('/admin/accounts')
    assert.equal(directory.invitations.length, 1)
    assert.ok(!JSON.stringify(directory).includes(invitation.code))
    const newcomer = client(service)
    await newcomer.api('/access/redeem', 'POST', { username: 'OWNER', password, code: invitation.code }, 409)
    const called = await Promise.all(
      ['one', 'two'].map((username) =>
        newcomer.raw('/access/redeem', 'POST', { username, password, code: invitation.code }),
      ),
    )
    assert.deepEqual(called.map((r) => r.status).sort(), [200, 400])
    const second = await admin.api('/admin/invitations', 'POST', {}, 201)
    await admin.api(`/admin/invitations/${second.id}`, 'DELETE')
    await newcomer.api('/access/redeem', 'POST', { username: 'someone', password, code: second.code }, 400)
    await admin.api(`/admin/accounts/${other.id}`, 'PATCH', { disabled: true })
    await member.api('/bootstrap', 'GET', undefined, 401)
    await newcomer.api('/access', 'POST', { username: other.username, password }, 401)
    await admin.api(`/admin/accounts/${other.id}`, 'PATCH', { disabled: false })
    await member.api('/resume', 'GET', undefined, 401)
    await newcomer.signIn(other.username)
    assert.equal(newcomer.session.account.id, other.id)
  } finally {
    await service.close()
  }
})

test('Password change rotates the signed-in session and revokes every previous login', async (t) => {
  const { service, member, other, admin } = await accountsFixture(t)
  try {
    const b = client(service)
    await b.signIn(other.username)
    const previous = member.session.id
    await member.api('/access/password', 'PUT', { current: 'wrong', password: 'a new test password' }, 401)
    await member.api('/access/password', 'PUT', { current: password, password: 'a new test password' })
    assert.notEqual(member.session.id, previous)
    await b.api('/resume', 'GET', undefined, 401)
    await member.api('/resume')
    await admin.api('/resume')
    await b.api('/access', 'POST', { username: other.username, password }, 401)
    await b.signIn(other.username, 'a new test password')
  } finally {
    await service.close()
  }
})

test('Only the first successful registration can become administrator', async (t) => {
  const root = storage(t)
  const service = createApp({ root, pluginDir: join(root, 'empty') })
  try {
    const users = [client(service), client(service)]
    const results = await Promise.all(
      users.map((user, i) => user.raw('/access/setup', 'POST', { username: `candidate-${i}`, password })),
    )
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 409])
    const winner = results.findIndex((r) => r.ok)
    const owner = users[winner]!
    await owner.signIn(`candidate-${winner}`)
    const { members } = await owner.api('/admin/accounts')
    assert.equal(members.length, 1)
    assert.equal(members[0].admin, true)
    assert.deepEqual(await users[1 - winner]!.api('/access'), { setup: false })
  } finally {
    await service.close()
  }
})

test('Expired sessions, expired invitations and forged roles are rejected even with a valid cookie', async (t) => {
  const { root, service, member, admin } = await accountsFixture(t)
  const db = new DatabaseSync(join(root, 'system.sqlite'))
  try {
    const guest = client(service)
    await guest.api('/access/setup', 'POST', { username: 'rogue', password, admin: true }, 400)
    await admin.api('/admin/accounts', 'POST', { username: 'rogue', password, admin: true }, 400)
    const invite = await admin.api('/admin/invitations', 'POST', {}, 201)
    db.prepare('UPDATE invitations SET expires_at=0 WHERE id=?').run(invite.id)
    await guest.api('/access/redeem', 'POST', { username: 'expired', password, code: invite.code }, 400)
    db.prepare('UPDATE sessions SET expires_at=0 WHERE id=?').run(member.session.id)
    await member.api('/bootstrap', 'GET', undefined, 401)
    await member.api('/app-settings', 'PATCH', { temperature: 0.2 }, 401)
    await admin.api('/bootstrap')
    assert.equal((await admin.api('/admin/accounts')).members.length, 2)
  } finally {
    db.close()
    await service.close()
  }
})

test('Access rejects overlarge bodies, limits repeated failures and issues secure cookies on a trusted HTTPS origin', async (t) => {
  const root = storage(t)
  const origin = 'https://nobot.example.org'
  const service = createApp({ root, pluginDir: join(root, 'empty'), origins: [origin] })
  try {
    const headers = { origin, 'x-nobot': '1', 'content-type': 'application/json', 'accept-language': 'en' }
    const post = (route: string, fields: unknown) =>
      service.app.request(`${origin}/api/access${route}`, { method: 'POST', headers, body: JSON.stringify(fields) })
    const initialized = await post('/setup', { username: 'panel', password })
    assert.equal(initialized.status, 200)
    const cookie = initialized.headers.get('set-cookie')!
    assert.match(cookie, /^__Host-/)
    assert.match(cookie, /; Secure/)
    assert.equal((await post('', { username: 'panel', password: 'x'.repeat(9000) })).status, 413)
    for (let i = 0; i < 10; i++)
      assert.equal((await post('/redeem', { username: 'member', password, code: 'invalid' })).status, 400)
    const blocked = await post('', { username: 'unknown', password })
    assert.equal(blocked.status, 429)
    assert.match(await blocked.text(), /Too many/)
  } finally {
    await service.close()
  }
})

test('Public hosts check the corresponding origin and cannot reuse one another’s cookies', async (t) => {
  const root = storage(t)
  const a = 'https://a.example.org',
    b = 'https://b.example.org'
  const service = createApp({ root, origins: [a, b] })
  try {
    const request = (target: string, origin: string, cookie = '') =>
      service.app.request(`${target}/api/access`, { headers: { origin, cookie } })
    for (const [target, origin] of [
      [a, b],
      [b, a],
      [a, 'http://a.example.org'],
      ['https://other.example.org', a],
      ['http://localhost', 'http://localhost'],
    ] as const) {
      assert.equal((await request(target, origin)).status, 403)
    }
    const login = async (target: string, path: string) => {
      const res = await service.app.request(`${target}/api/access${path}`, {
        method: 'POST',
        headers: { origin: target, 'x-nobot': '1', 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'owner', password }),
      })
      assert.equal(res.status, 200)
      const header = res.headers.get('set-cookie')!
      assert.match(header, /^__Host-/)
      assert.match(header, /; Secure/)
      return header.split(';')[0]!
    }
    const first = await login(a, '/setup')
    const second = await login(b, '')
    assert.notEqual(first.split('=')[0], second.split('=')[0])
    for (const [target, own, foreign] of [
      [a, first, second],
      [b, second, first],
    ] as const) {
      assert.match(await (await request(target, target, own)).text(), /"session"/)
      assert.doesNotMatch(await (await request(target, target, foreign)).text(), /"session"/)
    }
    assert.equal((await service.app.request('http://127.0.0.1/api/health')).status, 200)
  } finally {
    await service.close()
  }
})
