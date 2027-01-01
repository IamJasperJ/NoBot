import { Hono } from 'hono'
import { z } from 'zod'
import type { ChatStore } from '../chats/store.ts'
import { ChatViews, resumeTarget } from '../chats/views.ts'
import { translator } from '../i18n/index.ts'
import { createBookImports } from '../imports/books.ts'
import { createCardImports } from '../imports/cards.ts'
import { createDownloader } from '../imports/remote.ts'
import { PluginHost } from '../plugins/host.ts'
import { PanelSessions } from '../plugins/panels.ts'
import { createWarmup } from '../prompt/warmup.ts'
import { Generations } from '../runtime/generations.ts'
import { LoginManager } from '../runtime/login.ts'
import { atlasRoutes } from './atlas.ts'
import { bookRoutes } from './books.ts'
import { cardImportRoutes, characterRoutes } from './characters.ts'
import { chatRoutes, resumeView } from './chats.ts'
import { messageFrame } from './frame.ts'
import { groupRoutes } from './groups.ts'
import { limitBody, reportErrors } from './http.ts'
import { imageRoutes } from './image-tasks.ts'
import { mediaRoutes } from './images.ts'
import { id, rev, uuid } from './input.ts'
import { loreRoutes } from './lore.ts'
import { macroRoutes } from './macros.ts'
import { playRoutes } from './play.ts'
import { pluginRoutes } from './plugins.ts'
import { promptRoutes } from './prompts.ts'
import { quickReplyRoutes } from './quick-replies.ts'
import { regexRoutes } from './regex.ts'
import { settingsRoutes } from './settings.ts'
import { storageRoutes } from './storage.ts'
import { tavernImportRoutes } from './tavern-import.ts'
import { themeRoutes } from './themes.ts'
import { variableRoutes } from './variables.ts'
import { versionRoutes } from './versions.ts'
import { worldRoutes } from './worlds.ts'

export function bootstrap(store: ChatStore) {
  const selected = store.worlds.selectedId()
  return {
    settings: store.preferences.read(),
    selectedWorldId: selected,
    selectedChatId: store.selectedChatId(selected),
    worlds: store.worlds.list().map((w) => ({ id: Number(w.id), name: String(w.name), chats: Number(w.chats) })),
  }
}

export function createWorkspace(store: ChatStore, downloader = createDownloader()) {
  const app = new Hono()
  const t = translator(() => store.preferences.read().language)
  const jobs = new Generations(store, t)
  const views = new ChatViews(store)
  const warmup = createWarmup(store)
  const auth = new LoginManager(t, store.catalog)
  const plugins = new PluginHost(store, t, () => jobs.pendingRuns())
  const cardImports = createCardImports(store, downloader)
  const bookImports = createBookImports(store, downloader)
  const panels = new PanelSessions(plugins, store, (chat) => jobs.assertIdle(chat))
  const services = { store, jobs, auth, t, cardImports, bookImports, panels }
  reportErrors(app, t, store.catalog.redactKeys)
  const tabKey = z.string().regex(/^(?:[0-9a-f-]{36}:)?[a-f0-9]{32}$/)
  app.use('/api/*', (c, next) => {
    const tab = c.req.header('x-nobot-tab')
    return tab === undefined ? next() : views.run(tabKey.parse(tab), next)
  })
  storageRoutes(app, services, () => imageTasks.busy() || imports.busy())
  // Register bounded binary uploads before applying the standard workspace limit.
  const imports = tavernImportRoutes(app, services)
  cardImportRoutes(app, services)
  app.use('/api/*', limitBody('workspace', t))
  app.get('/api/message-frame', messageFrame)
  app.get('/api/bootstrap', (c) => c.json(bootstrap(store)))
  // Resume with the current page and participant summaries. Defer images and other chats until requested.
  app.get('/api/resume', async (c) => {
    const run = c.req.header('x-nobot-run')
    const world = c.req.header('x-nobot-world')
    const prior =
      world === undefined
        ? undefined
        : {
            worldId: id.parse(Number(world)),
            chatId: rev.parse(Number(c.req.header('x-nobot-chat'))) || null,
          }
    const target = resumeTarget(store, prior)
    const cursor = target.cursor
    // Capture before rendering: a concurrent update while the worker is busy must invalidate this page.
    const version =
      cursor && !jobs.current(cursor) ? views.version(cursor, store.timeline.presentationVersion(cursor)) : undefined
    const stamp = cursor && version ? version(cursor.revision) : undefined
    const cached = c.req.header('if-none-match')
    if (stamp && !run) {
      const tag = `"${stamp}"`
      c.header('ETag', tag)
      if (cached === tag) return c.body(null, 304)
    }
    // An incremental reply may reuse the prefix only if its presentation is still current.
    const view = await resumeView(services, c.req.raw.signal, target, {
      runId: run,
      displayVersion: c.req.header('x-nobot-display'),
      canReuse: (revision) => !cached || (!!version && cached === `"${version(revision)}"`),
    })
    if (!run && !jobs.pendingRuns().length) warmup.schedule(view.chat?.cursor)
    return c.json({ ...view, stamp })
  })
  app.get('/api/activity', (c) => c.json(jobs.activity.list()))
  app.delete('/api/activity/:id', (c) => {
    jobs.activity.cancel(uuid(c))
    return c.json({ ok: true })
  })
  settingsRoutes(app, services)
  themeRoutes(app, services)
  pluginRoutes(app, plugins, services)
  mediaRoutes(app, services)
  const imageTasks = imageRoutes(app, plugins, services)
  quickReplyRoutes(app, services)
  regexRoutes(app, services)
  variableRoutes(app, services)
  promptRoutes(app, services)
  playRoutes(app, services)
  characterRoutes(app, services)
  atlasRoutes(app, services)
  worldRoutes(app, services)
  chatRoutes(app, services)
  versionRoutes(app, services)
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
      warmup.close()
      imageTasks.close()
      views.close()
      panels.close()
      await Promise.all([jobs.close(), auth.stop(), store.files.drain()])
      await imports.close()
      cardImports.close()
      await plugins.close()
      store.close()
    },
  }
}
