import { randomBytes, timingSafeEqual } from 'node:crypto'
import type { Hono } from 'hono'
import { deleteCookie, getCookie, setCookie } from 'hono/cookie'
import { z } from 'zod'
import { DomainError, type Translator } from '../i18n/index.ts'
import { input } from './input.ts'

export interface Access {
  password?: string
  origin?: string
}
export function localHost(host: string) {
  return ['localhost', '127.0.0.1', '[::1]', '::1'].includes(host)
}

export function installAccess(app: Hono, { password, origin }: Access, t: Translator) {
  const sessions = new Map<string, number>()
  const name = 'nobot_session'
  const allowed = origin ? new URL(origin) : undefined
  if (allowed && !password && !localHost(allowed.hostname)) throw new DomainError('REMOTE_PASSWORD_REQUIRED')
  app.use('/api/*', async (c, next) => {
    c.header('Cache-Control', 'no-store')
    c.header('X-Content-Type-Options', 'nosniff')
    c.header('Cross-Origin-Resource-Policy', 'same-origin')
    const url = new URL(c.req.url)
    const host = c.req.header('host') ?? url.host
    const from = c.req.header('origin')
    const permitted =
      allowed?.host === host ? allowed.origin : localHost(url.hostname) && url.host === host ? url.origin : null
    if (
      !permitted ||
      (from && from !== permitted) ||
      c.req.header('sec-fetch-site') === 'cross-site' ||
      (c.req.method !== 'GET' && c.req.header('x-nobot') !== '1')
    )
      return c.json({ error: t('请求来源不受信任。') }, 403)
    if (password && !['/api/access', '/api/health'].includes(url.pathname)) {
      const token = getCookie(c, name)
      if (!token || (sessions.get(token) ?? 0) <= Date.now()) return c.json({ error: t('请登录 NoBot。') }, 401)
    }
    await next()
  })
  app.post('/api/access', async (c) => {
    if (!password) return c.json({ ok: true })
    const body = await input(c, z.strictObject({ password: z.string().max(1024) }))
    const actual = Buffer.from(body.password)
    const expected = Buffer.from(password)
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected))
      return c.json({ error: t('访问密码不正确。') }, 401)
    for (const [id, until] of sessions) if (until < Date.now()) sessions.delete(id)
    const token = randomBytes(32).toString('hex')
    const maxAge = 7 * 86400
    sessions.set(token, Date.now() + maxAge * 1000)
    setCookie(c, name, token, {
      httpOnly: true,
      secure: allowed?.protocol === 'https:',
      sameSite: 'Strict',
      path: '/',
      maxAge,
    })
    return c.json({ ok: true })
  })
  app.delete('/api/access', (c) => {
    sessions.delete(getCookie(c, name) ?? '')
    deleteCookie(c, name, { path: '/' })
    return c.json({ ok: true })
  })
}
