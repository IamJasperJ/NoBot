import { randomUUID } from 'node:crypto'
import type { Hono } from 'hono'
import { html } from 'hono/html'
import { clipRef } from '../../shared/clips.ts'
import { externalImage, imagePrefix, isImageUrl } from '../../shared/images.ts'
import { avatarThumbnails } from '../characters/avatars.ts'
import { DomainError } from '../i18n/index.ts'
import { id, type Services, uuid } from './input.ts'

// Browsers seek with a single byte range. Invalid or unsatisfiable ranges must not
// fall through to streaming the entire clip.
function range(header: string | undefined, size: number) {
  if (!header) return { start: 0, end: size - 1 }
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header)
  if (!match || (!match[1] && !match[2])) return
  const start = match[1] ? Number(match[1]) : Math.max(size - Number(match[2]), 0)
  const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1
  if (start > end || start >= size) return
  return { start, end }
}

export function mediaRoutes(app: Hono, { store, t }: Services) {
  const { images, clips } = store
  const thumbnail = avatarThumbnails(store)
  app.get('/api/images/:id/avatar', async (c) => {
    const id = c.req.param('id')
    if (!isImageUrl(imagePrefix + id)) throw new DomainError('AVATAR_NOT_FOUND')
    const preview = await thumbnail(id)
    return c.body(preview, 200, {
      'Content-Type': 'image/webp',
      'Cache-Control': 'private, max-age=86400, immutable',
      Vary: 'Cookie',
    })
  })
  app.get('/api/clips/:kind/:id', (c) => {
    const ref = clipRef(c.req.path)
    const clip = ref && clips.open(ref.kind, ref.id)
    if (!clip) return c.notFound()
    c.header('Accept-Ranges', 'bytes')
    const header = c.req.header('range')
    const bounds = range(header, clip.size)
    if (!bounds) return c.body(null, 416, { 'Content-Range': `bytes */${clip.size}` })
    const { start, end } = bounds
    if (header) c.header('Content-Range', `bytes ${start}-${end}/${clip.size}`)
    c.header('Content-Type', clip.type)
    c.header('Content-Length', String(end - start + 1))
    c.header('Content-Disposition', 'inline')
    c.header('Content-Security-Policy', "sandbox; default-src 'none'; frame-ancestors 'none'")
    let position = start
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        const length = Math.min(256 * 1024, end - position + 1)
        const bytes = clip.read(position, length)
        if (bytes?.byteLength !== length) throw new Error('Incomplete media read')
        controller.enqueue(bytes)
        position += length
        if (position > end) controller.close()
      },
    })
    return c.body(stream, header ? 206 : 200)
  })
  // Only the opaque child document can load the specified image origin. No backend fetch or proxy.
  app.get('/api/images/external', (c) => {
    const url = externalImage(c.req.query('url'))
    if (!url || c.req.header('sec-fetch-dest') !== 'iframe') return c.notFound()
    const nonce = randomUUID()
    c.header('X-Frame-Options', 'SAMEORIGIN')
    c.header(
      'Content-Security-Policy',
      `sandbox allow-scripts; default-src 'none'; script-src 'nonce-${nonce}'; img-src ${url.origin}; style-src 'unsafe-inline'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'`,
    )
    return c.html(html`<!doctype html><meta charset="utf-8">
      <style>body{margin:0;overflow:hidden;color:#888}img{display:block;width:100%;height:auto}</style>
      <img referrerpolicy="no-referrer" src="${url.href}" alt="${t('外部图片加载失败。')}">
      <script nonce="${nonce}">
        const img = document.images[0]
        function measure() {
          parent.postMessage({type:'nobot:image-size',width:img.naturalWidth,height:img.naturalHeight}, '*')
        }
        if (img.complete) measure()
        else {
          img.onload = measure
          img.onerror = measure
        }
      </script>`)
  })
  app.post('/api/images', async (c) => {
    const purpose = c.req.query('purpose')
    const owner = purpose === 'draft' ? id.parse(Number(c.req.query('chat'))) : undefined
    const bytes = Buffer.from(await c.req.arrayBuffer())
    c.req.raw.signal.throwIfAborted()
    return store.transaction(() => {
      const url = images.add(bytes, purpose === 'wallpaper')
      const ticket = owner === undefined ? undefined : store.mediaHolds.draft(url.slice(imagePrefix.length), owner)
      return c.json({ url, ticket }, 201)
    })
  })
  app.delete('/api/images/drafts/:id', (c) => {
    store.mediaHolds.release(uuid(c))
    return c.json({ ok: true })
  })
  app.post('/api/images/:id/wallpaper', (c) => {
    store.mediaHolds.wallpaper(c.req.param('id'))
    return c.json({ ok: true })
  })
  app.get('/api/images/:id', (c) => {
    const { type, body } = images.get(c.req.param('id'))
    return c.body(new Uint8Array(body), 200, { 'Content-Type': type, 'Cache-Control': 'private, no-store' })
  })
}
