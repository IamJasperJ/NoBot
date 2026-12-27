import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { routePath } from 'hono/route'
import { z } from 'zod'
import { ChatStore } from '../chats/store.ts'
import { Conflict, DomainError, translator } from '../i18n/index.ts'
import { createBookImports } from '../imports/books.ts'
import { createCardImports } from '../imports/cards.ts'
import { createDownloader } from '../imports/remote.ts'
import { PluginHost } from '../plugins/host.ts'
import { PanelSessions } from '../plugins/panels.ts'
import { redactKeys } from '../providers/models.ts'
import { Generations } from '../runtime/generations.ts'
import { logFailure } from '../runtime/log.ts'
import { LoginManager } from '../runtime/login.ts'
import { type Access, installAccess } from './access.ts'
import { atlasRoutes } from './atlas.ts'
import { bookRoutes } from './books.ts'
import { characterRoutes } from './characters.ts'
import { chatRoutes, chatView } from './chats.ts'
import { groupRoutes } from './groups.ts'
import { loreRoutes } from './lore.ts'
import { macroRoutes } from './macros.ts'
import { playRoutes } from './play.ts'
import { pluginRoutes } from './plugins.ts'
import { promptRoutes } from './prompts.ts'
import { regexRoutes } from './regex.ts'
import { settingsRoutes } from './settings.ts'
import { themeRoutes } from './themes.ts'
import { variableRoutes } from './variables.ts'
import { worldRoutes } from './worlds.ts'

export function bootstrap(store: ChatStore, protectedSite: boolean) {
  const selected = store.worlds.selectedId()
  return {
    settings: store.preferences.read(),
    protectedSite,
    selectedWorldId: selected,
    selectedChatId: store.selectedChatId(selected),
    worlds: store.worlds.list().map((w) => ({ id: Number(w.id), name: String(w.name), chats: Number(w.chats) })),
  }
}

export function createApp(store = new ChatStore(), access: Access = {}, downloader = createDownloader()) {
  const app = new Hono()
  const t = translator(() => store.preferences.read().language)
  const jobs = new Generations(store, t)
  const auth = new LoginManager(t)
  const plugins = new PluginHost(store, t, () => jobs.pendingRuns())
  const cardImports = createCardImports(store, downloader)
  const bookImports = createBookImports(store, downloader)
  const panels = new PanelSessions(plugins, store, (chat) => jobs.assertIdle(chat))
  const services = { store, jobs, auth, t, cardImports, bookImports, panels }
  installAccess(app, access, t)
  // The Node adapter can supply a stream even for an empty DELETE. Count bytes when the length is unknown.
  // Rebuild the request from its URL and headers because the original stream has already been consumed.
  app.use('/api/*', async (c, next) => {
    const raw = c.req.raw
    const limit = 12 * 1024 * 1024
    const length = raw.headers.get('content-length')
    const reject = () => c.json({ error: t('请求内容不能超过 12 MB。') }, 413)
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
        headers: raw.headers,
        body: total ? Buffer.concat(chunks) : undefined,
      })
    }
    await next()
  })
  app.onError((error, c) => {
    if (error instanceof z.ZodError)
      return c.json({ error: t('输入格式无效，请检查必填内容和长度。'), field: error.issues[0]?.path.join('.') }, 400)
    if (error instanceof HTTPException) return c.json({ error: t('请求无效。') }, error.status)
    if (error instanceof DomainError) {
      const message = redactKeys(t(error)).slice(0, 500)
      return c.json({ error: message }, error instanceof Conflict ? 409 : 400)
    }
    // Record the route template only. Query strings and path parameters may identify a user.
    logFailure({ event: 'http.request_failed', method: c.req.method, route: routePath(c), status: 500 }, error)
    return c.json({ error: t('服务暂时无法处理这个请求。') }, 500)
  })
  app.get('/api/health', (c) => c.json({ status: 'ok' }))
  app.get('/api/bootstrap', (c) => c.json(bootstrap(store, Boolean(access.password))))
  // Resume with the current page and participant summaries. Defer images and other chats until requested.
  app.get('/api/resume', (c) => {
    const worldId = store.worlds.selectedId()
    const id = store.selectedChatId(worldId)
    return c.json({ worldId, chat: id === null ? null : chatView(services, store.cursor(id, worldId)) })
  })
  settingsRoutes(app, services)
  themeRoutes(app, services)
  pluginRoutes(app, plugins, services)
  regexRoutes(app, services)
  variableRoutes(app, services)
  promptRoutes(app, services)
  playRoutes(app, services)
  characterRoutes(app, services)
  atlasRoutes(app, services)
  worldRoutes(app, services)
  chatRoutes(app, services)
  groupRoutes(app, services)
  loreRoutes(app, services)
  macroRoutes(app, services)
  bookRoutes(app, services)
  app.all('/api/*', (c) => c.json({ error: t('接口不存在。') }, 404))
  return {
    app,
    ...services,
    plugins,
    async close() {
      panels.close()
      await Promise.all([jobs.close(), auth.stop(), store.files.drain()])
      cardImports.close()
      await plugins.close()
      store.close()
    },
  }
}
