import { readFileSync } from 'node:fs'
import type { Hono } from 'hono'
import { pluginId } from '../../shared/plugins.ts'
import type { PluginHost } from '../plugins/host.ts'
import { sdkSource } from '../plugins/sdk/source.ts'
import { isolatedFrame } from './frame.ts'
import { rev } from './input.ts'

const shell = `
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
body{font:15px/1.45 system-ui;margin:10px;overflow-wrap:anywhere}
input,button,textarea,select{font:inherit}
html:not([data-presentation="floating"]),html[data-presentation="floating"] body{color-scheme:var(--panel-theme,normal)}
html[data-presentation="floating"]{color-scheme:normal;background:transparent;overflow:hidden}
html[data-presentation="floating"] body{margin:0;background:transparent;color:CanvasText}
</style>
<script>
${readFileSync(new URL('../plugins/panel-runtime.js', import.meta.url), 'utf8')}
`

export function pluginPanelRoute(app: Hono, host: PluginHost) {
  app.get('/api/plugins/:id/panel/:revision', (c) => {
    if (c.req.header('sec-fetch-dest') !== 'iframe') return c.notFound()
    const { panel } = host.surface(pluginId.parse(c.req.param('id')), rev.parse(Number(c.req.param('revision'))))
    return isolatedFrame(
      c,
      `<!doctype html><html data-api="${panel.api ?? 'compatibility'}" data-presentation="${panel.presentation}">${shell}${sdkSource()}</script><body>${panel.html}`,
    )
  })
}
