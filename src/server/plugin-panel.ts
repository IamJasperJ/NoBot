import { readFileSync } from 'node:fs'
import type { Hono } from 'hono'
import { pluginId } from '../../shared/plugins.ts'
import type { PluginHost } from '../plugins/host.ts'
import { rev } from './input.ts'

// The panel is an opaque origin even if the embedding page omits its sandbox attribute.
// Inline code belongs to the isolated document only. The application keeps its own CSP.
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

const sdk = readFileSync(new URL('../plugins/panel-runtime.js', import.meta.url), 'utf8')
const shell = `<!doctype html>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>body{font:15px/1.45 system-ui;margin:10px;overflow-wrap:anywhere}input,button,textarea,select{font:inherit}</style>
<script>
${sdk}
</script>
<body>`

export function pluginPanelRoute(app: Hono, host: PluginHost) {
  app.get('/api/plugins/:id/panel/:revision', (c) => {
    if (c.req.header('sec-fetch-dest') !== 'iframe') return c.notFound()
    const html = host.panel(pluginId.parse(c.req.param('id')), rev.parse(Number(c.req.param('revision'))))
    c.header('Content-Security-Policy', policy)
    c.header('X-Frame-Options', 'SAMEORIGIN')
    c.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), clipboard-read=(), clipboard-write=()')
    return c.html(shell + html)
  })
}
