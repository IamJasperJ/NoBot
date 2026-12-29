import type { Context, Hono } from 'hono'
import { deleteCookie, getCookie, setCookie } from 'hono/cookie'
import { z } from 'zod'
import {
  type AccessState,
  changePassword,
  newUser,
  publication,
  redeem,
  type Session,
  signIn,
} from '../../shared/accounts.ts'
import { AccountEvents } from '../accounts/events.ts'
import { digest } from '../accounts/passwords.ts'
import { type Accounts, sessionLifetime } from '../accounts/store.ts'
import { DomainError } from '../i18n/index.ts'
import type { SharedModels } from '../providers/shared.ts'
import { browserText, limitBody } from './http.ts'
import { input, uuid } from './input.ts'

export type ServerEnv = {
  Variables: { session: Session; secure: boolean }
  Bindings: { incoming?: import('node:http').IncomingMessage }
}

export function localHost(host: string) {
  return ['localhost', '127.0.0.1', '[::1]', '::1'].includes(host)
}

export function protectOrigin(app: Hono<ServerEnv>, origins: readonly string[]) {
  // A proxy terminates TLS. Match the request host to its own public origin, never the whole list.
  const allowed = new Map(origins.map((origin) => [new URL(origin).host, origin]))
  app.use('/api/*', async (c, next) => {
    c.header('Cache-Control', 'private, no-store')
    c.header('X-Content-Type-Options', 'nosniff')
    c.header('Cross-Origin-Resource-Policy', 'same-origin')
    const url = new URL(c.req.url)
    const host = c.req.header('host') ?? url.host
    const from = c.req.header('origin')
    const local = localHost(url.hostname) && url.host === host && (!allowed.size || c.req.path === '/api/health')
    const permitted = allowed.get(host) ?? (local ? url.origin : null)
    if (
      !permitted ||
      (from !== undefined && from !== permitted) ||
      c.req.header('sec-fetch-site') === 'cross-site' ||
      (c.req.method !== 'GET' && c.req.header('x-nobot') !== '1')
    )
      return c.json({ error: browserText(c)('请求来源不受信任。') }, 403)
    c.set('secure', permitted.startsWith('https://'))
    await next()
  })
}

class Attempts {
  private readonly entries = new Map<string, { until: number; count: number }>()
  enter(key: string) {
    const now = Date.now()
    const previous = this.entries.get(key)
    const entry = previous && previous.until > now ? previous : { until: now + 60_000, count: 0 }
    if (entry.count >= 10) throw new DomainError('AUTH_THROTTLED')
    if (this.entries.size >= 2048) {
      for (const [name, data] of this.entries) if (data.until <= now) this.entries.delete(name)
      if (this.entries.size >= 2048 && !previous) throw new DomainError('AUTH_THROTTLED')
    }
    entry.count++
    this.entries.set(key, entry)
    return () => this.entries.delete(key)
  }
}

export function installAccess(
  app: Hono<ServerEnv>,
  accounts: Accounts,
  models: SharedModels,
  interrupt: (userId: string, sessionId?: string) => void,
) {
  const attempts = new Attempts()
  const events = new AccountEvents()
  function revoke(account: string, session?: string) {
    events.revoke(account, session)
    interrupt(account, session)
  }
  const cookie = (c: Context<ServerEnv>) =>
    `${c.get('secure') ? '__Host-' : ''}nobot_${digest(new URL(c.req.url).host).slice(0, 16)}`
  const current = (c: Context<ServerEnv>) => accounts.session(getCookie(c, cookie(c)))
  const signedIn = (c: Context<ServerEnv>, login: { token: string; session: Session }) => {
    const previous = current(c)
    if (previous) {
      accounts.revoke(previous)
      revoke(previous.account.id, previous.id)
    }
    setCookie(c, cookie(c), login.token, {
      httpOnly: true,
      secure: c.get('secure'),
      sameSite: 'Strict',
      path: '/',
      maxAge: sessionLifetime / 1000,
    })
    return c.json({ session: login.session, setup: false } satisfies AccessState)
  }
  app.use('/api/access/*', limitBody('account'))
  app.use('/api/admin/*', limitBody('account'))
  app.get('/api/access', (c) =>
    c.json({
      setup: !accounts.initialized(),
      session: current(c),
    } satisfies AccessState),
  )
  const attempt = (c: Context<ServerEnv>) => {
    const peer = c.env?.incoming?.socket?.remoteAddress ?? 'local'
    return attempts.enter(peer)
  }
  app.post('/api/access', async (c) => {
    const accept = attempt(c)
    const login = await accounts.login(await input(c, signIn))
    accept()
    return signedIn(c, login)
  })
  app.post('/api/access/setup', async (c) => {
    const accept = attempt(c)
    const login = await accounts.initialize(await input(c, newUser))
    accept()
    return signedIn(c, login)
  })
  app.post('/api/access/redeem', async (c) => {
    const accept = attempt(c)
    const login = await accounts.redeem(await input(c, redeem))
    accept()
    return signedIn(c, login)
  })

  app.use('/api/*', async (c, next) => {
    const session = current(c)
    if (!session) return c.json({ error: browserText(c)('请登录 NoBot。') }, 401)
    // The cookie is shared across tabs. A stale tab must never submit a draft to the new account.
    const bound = c.req.header('x-nobot-session') ?? c.req.query('_session')
    if ((c.req.method !== 'GET' || bound !== undefined) && bound !== session.id)
      return c.json({ error: browserText(c)('账号已切换，请刷新后重试。') }, 401)
    c.set('session', session)
    await next()
  })
  app.get('/api/access/changes', (c) => events.subscribe(c.get('session')))
  app.delete('/api/access', (c) => {
    const session = c.get('session')
    accounts.revoke(session)
    revoke(session.account.id, session.id)
    deleteCookie(c, cookie(c), { path: '/', secure: c.get('secure'), sameSite: 'Strict' })
    return c.json({ ok: true })
  })
  app.put('/api/access/password', async (c) => {
    const session = c.get('session')
    const { current, password } = await input(c, changePassword)
    const accept = attempts.enter(session.account.id)
    const login = await accounts.change(session, current, password)
    revoke(session.account.id)
    accept()
    return signedIn(c, login)
  })
  app.use('/api/admin/*', async (c, next) => {
    if (!c.get('session').account.admin) return c.json({ error: browserText(c)('仅管理员可以执行此操作。') }, 403)
    await next()
  })
  app.get('/api/admin/accounts', (c) => c.json(accounts.directory()))
  app.post('/api/admin/accounts', async (c) => c.json(await accounts.createMember(await input(c, newUser)), 201))
  app.patch('/api/admin/accounts/:id', async (c) => {
    const { disabled } = await input(c, z.strictObject({ disabled: z.boolean() }))
    const id = uuid(c)
    accounts.setDisabled(id, disabled)
    if (disabled) revoke(id)
    return c.json({ ok: true })
  })
  app.post('/api/admin/invitations', (c) => c.json(accounts.invite(), 201))
  app.delete('/api/admin/invitations/:id', (c) => {
    accounts.revokeInvite(uuid(c))
    return c.json({ ok: true })
  })
  app.get('/api/admin/models', (c) => c.json(models.manage()))
  app.post('/api/admin/models', async (c) => {
    const published = await models.publish(await input(c, publication))
    events.modelsChanged()
    return c.json(published, 201)
  })
  app.delete('/api/admin/models/:id', async (c) => {
    await models.revoke(uuid(c))
    events.modelsChanged()
    return c.json({ ok: true })
  })
  return events
}
