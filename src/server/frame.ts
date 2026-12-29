import { readFileSync } from 'node:fs'
import type { Context } from 'hono'

// Active content gets a unique opaque origin even when the embedder omits the iframe sandbox.
const policy = [
  'sandbox allow-scripts',
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  'img-src data:',
  "form-action 'none'",
  "base-uri 'none'",
  "frame-ancestors 'self'",
].join('; ')

export function isolatedFrame(c: Context, html: string) {
  c.header('Content-Security-Policy', policy)
  c.header('X-Frame-Options', 'SAMEORIGIN')
  c.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), clipboard-read=(), clipboard-write=()')
  return c.html(html)
}

const runtime = readFileSync(new URL('./message-runtime.js', import.meta.url), 'utf8')
export function messageFrame(c: Context) {
  if (c.req.header('sec-fetch-dest') !== 'iframe') return c.notFound()
  return isolatedFrame(c, `<!doctype html><meta charset="utf-8"><script>${runtime}</script>`)
}
