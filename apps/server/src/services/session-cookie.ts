import { createHash } from 'node:crypto'
import type { Context } from 'hono'
import { setCookie } from 'hono/cookie'

export const hashToken = (token: string) => createHash('sha256').update(token).digest('hex')

export const miniAppCookie = 'nobot_miniapp_session'
export const miniAppLifetime = 2 * 60 * 60 * 1000
export function writeMiniAppCookie(c: Context, token: string) {
  // Telegram Web 的 iframe 需要跨站 cookie；CHIPS 将其限制在当前顶层站点分区。
  setCookie(c, miniAppCookie, token, {
    httpOnly: true,
    secure: true,
    sameSite: 'None',
    partitioned: true,
    path: '/',
    maxAge: miniAppLifetime / 1000,
  })
}
