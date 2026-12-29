import type { Hono } from 'hono'
import { html } from 'hono/html'
import { externalImage } from '../../shared/images.ts'
import type { Services } from './input.ts'

export function mediaRoutes(app: Hono, { store: { images }, t }: Services) {
  // Only the opaque child document can load the specified image origin. No backend fetch or proxy.
  app.get('/api/images/external', (c) => {
    const url = externalImage(c.req.query('url'))
    if (!url || c.req.header('sec-fetch-dest') !== 'iframe') return c.notFound()
    c.header('X-Frame-Options', 'SAMEORIGIN')
    c.header(
      'Content-Security-Policy',
      `sandbox; default-src 'none'; img-src ${url.origin}; style-src 'unsafe-inline'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'`,
    )
    return c.html(html`<!doctype html><meta charset="utf-8">
      <style>body{margin:0;color:#888}img{display:block;width:100vw;height:100vh;object-fit:contain}</style>
      <img referrerpolicy="no-referrer" src="${url.href}" alt="${t('外部图片加载失败。')}">`)
  })
  app.post('/api/images', async (c) => c.json({ url: images.add(Buffer.from(await c.req.arrayBuffer())) }, 201))
  app.get('/api/images/:id', (c) => {
    const { type, body } = images.get(c.req.param('id'))
    return c.body(new Uint8Array(body), 200, { 'Content-Type': type, 'Cache-Control': 'private, no-store' })
  })
}
