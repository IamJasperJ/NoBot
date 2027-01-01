import type { Context, Env, Hono, MiddlewareHandler } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { routePath } from 'hono/route'
import { z } from 'zod'
import { maxCardBytes } from '../../shared/imports.ts'
import { Conflict, DomainError, type Translator, translator } from '../i18n/index.ts'
import { logFailure } from '../runtime/log.ts'

const en = translator(() => 'en')
const zh = translator(() => 'zh')
export function browserText(c: Context) {
  return /^en(?:[,;-]|$)/i.test(c.req.header('accept-language') ?? '') ? en : zh
}

const limits = {
  account: { bytes: 8192, message: '请求内容不能超过 8 KB。' },
  card: { bytes: maxCardBytes, message: new DomainError('CARD_TOO_LARGE') },
  workspace: { bytes: 12 * 1024 * 1024, message: '请求内容不能超过 12 MB。' },
}
export function limitBody(area: keyof typeof limits, localize?: Translator): MiddlewareHandler {
  const { bytes: limit, message } = limits[area]
  // The Node adapter can supply a stream even for an empty DELETE. Count bytes when the length is unknown.
  // Rebuild the request from its URL and headers because the original stream has already been consumed.
  return async (c, next) => {
    const raw = c.req.raw
    const length = raw.headers.get('content-length')
    const reject = () => c.json({ error: (localize ?? browserText(c))(message) }, 413)
    if (length !== null && !raw.headers.has('transfer-encoding')) {
      if (Number(length) > limit) return reject()
    } else if (raw.body) {
      const chunks: Uint8Array[] = []
      let total = 0
      for await (const chunk of raw.body) {
        total += chunk.byteLength
        if (total > limit) return reject()
        chunks.push(chunk)
      }
      c.req.raw = new Request(raw.url, {
        method: raw.method,
        signal: raw.signal,
        headers: raw.headers,
        body: total ? Buffer.concat(chunks) : undefined,
      })
    }
    await next()
  }
}

export function errorStatus(error: DomainError) {
  if (error.code === 'BACKUP_LIMIT') return 413
  if (error.code === 'BACKUP_EXPIRED') return 410
  if (error.code === 'AUTH_THROTTLED') return 429
  if (error.code === 'ACCOUNT_LOGIN_FAILED' || error.code === 'SESSION_EXPIRED') return 401
  return error instanceof Conflict ? 409 : 400
}
export function reportErrors<E extends Env>(
  app: Hono<E>,
  localize?: Translator,
  redactKeys: (msg: string) => string = (value) => value,
) {
  app.onError((error, c) => {
    const t = localize ?? browserText(c)
    if (error instanceof z.ZodError)
      return c.json({ error: t('输入格式无效，请检查必填内容和长度。'), field: error.issues[0]?.path.join('.') }, 400)
    if (error instanceof HTTPException) return c.json({ error: t('请求无效。') }, error.status)
    if (error instanceof DomainError) {
      const message = redactKeys(t(error)).slice(0, 500)
      return c.json({ error: message, field: error.detail?.field }, errorStatus(error))
    }
    // Record the route template only. Query strings and path parameters may identify a user.
    logFailure({ event: 'http.request_failed', method: c.req.method, route: routePath(c), status: 500 }, error)
    return c.json({ error: t('服务暂时无法处理这个请求。') }, 500)
  })
}
