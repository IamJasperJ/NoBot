import { Hono } from 'hono'
import type { ChatStore } from '../chats/store.ts'
import { translator } from '../i18n/index.ts'
import { createBookImports } from '../imports/books.ts'
import { createCardImports } from '../imports/cards.ts'
import { createDownloader } from '../imports/remote.ts'
import { PluginHost } from '../plugins/host.ts'
import { PanelSessions } from '../plugins/panels.ts'
import { Generations } from '../runtime/generations.ts'
import { LoginManager } from '../runtime/login.ts'
import { atlasRoutes } from './atlas.ts'
import { bookRoutes } from './books.ts'
import { characterRoutes } from './characters.ts'
import { chatRoutes, chatView } from './chats.ts'
import { groupRoutes } from './groups.ts'
import { limitBody, reportErrors } from './http.ts'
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
  const auth = new LoginManager(t, store.catalog)
  const plugins = new PluginHost(store, t, () => jobs.pendingRuns())
  const cardImports = createCardImports(store, downloader)
  const bookImports = createBookImports(store, downloader)
  const panels = new PanelSessions(plugins, store, (chat) => jobs.assertIdle(chat))
  const services = { store, jobs, auth, t, cardImports, bookImports, panels }
  limitBody(app, '/api/*', 'workspace', t)
  reportErrors(app, t, store.catalog.redactKeys)
  app.get('/api/bootstrap', (c) => c.json(bootstrap(store)))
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
