import { readFileSync } from 'node:fs'
import type { Hono } from 'hono'
import { pluginId } from '../../shared/plugins.ts'
import type { PluginHost } from '../plugins/host.ts'
import { isolatedFrame } from './frame.ts'
import { rev } from './input.ts'

const sdk = ['panel-runtime.js', 'panel-chat.js', 'panel-floating.js']
  .map((file) => readFileSync(new URL(`../plugins/${file}`, import.meta.url), 'utf8'))
  .join('\n')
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
    return isolatedFrame(c, shell + html)
  })
}
