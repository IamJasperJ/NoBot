import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import type { Session } from '../shared/accounts.ts'
import { createApp } from '../src/server/app.ts'

export const password = 'test password only'
export function storage(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'nobot-accounts-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}
export type Host = ReturnType<typeof createApp>
export function client(service: Host) {
  let cookie = ''
  let session: Session | undefined
  async function raw(path: string, method = 'GET', body?: unknown, headers: Record<string, string> = {}) {
    return service.app.request(`http://localhost/api${path}`, {
      method,
      headers: {
        'x-nobot': '1',
        'content-type': 'application/json',
        ...((cookie && { cookie }) || {}),
        ...(session && { 'x-nobot-session': session.id }),
        ...headers,
      },
      body: body instanceof Uint8Array ? Buffer.from(body) : JSON.stringify(body),
    })
  }
  async function api(path: string, method = 'GET', body?: unknown, status = 200) {
    const response = await raw(path, method, body)
    const text = await response.text()
    assert.equal(response.status, status, `${method} ${path} ${response.status}: ${text.slice(0, 160)}`)
    const data = JSON.parse(text)
    if (response.ok && response.headers.has('set-cookie')) {
      cookie = response.headers.get('set-cookie')!.split(';')[0]!
      session = data.session
    }
    return data
  }
  return {
    raw,
    api,
    signIn: (username: string, pass = password) => api('/access', 'POST', { username, password: pass }),
    initialize: () => api('/access/setup', 'POST', { username: 'Owner', password }),
    get cookie() {
      return cookie
    },
    get session() {
      return session!
    },
  }
}
export async function accountsFixture(t: TestContext, root = storage(t)) {
  const service = createApp({ root, pluginDir: join(root, 'extensions') })
  const admin = client(service)
  const member = client(service)
  await admin.initialize()
  const other = await admin.api('/admin/accounts', 'POST', { username: '用户二', password }, 201)
  await member.signIn(other.username)
  return { service, root, admin, member, other }
}
