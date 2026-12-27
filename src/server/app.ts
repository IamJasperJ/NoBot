import { Hono } from 'hono'
import { Accounts } from '../accounts/store.ts'
import { createDownloader } from '../imports/remote.ts'
import { dataRoot, openLocalDatabase } from '../storage/database.ts'
import { installAccess, protectOrigin, type ServerEnv } from './access.ts'
import { reportErrors } from './http.ts'
import { Workspaces } from './workspaces.ts'

type ServerOptions = {
  root?: string
  origin?: string
  downloader?: ReturnType<typeof createDownloader>
  pluginDir?: string
}

// This is the only HTTP entry point. The account comes exclusively from a verified cookie.
export function createApp({
  root = dataRoot(),
  origin,
  downloader = createDownloader(),
  pluginDir,
}: ServerOptions = {}) {
  const app = new Hono<ServerEnv>()
  const accounts = new Accounts(openLocalDatabase('system', root))
  const spaces = new Workspaces(root, downloader, pluginDir)
  protectOrigin(app, origin)
  reportErrors(app)
  app.get('/api/health', (c) => c.json({ status: 'ok' }))
  const events = installAccess(app, origin, accounts, spaces.shared, (account, session) =>
    spaces.revoke(account, session),
  )
  app.all('/api/*', (c) => spaces.dispatch(c.get('session'), c.req.raw))
  return {
    app,
    async close() {
      events.close()
      await spaces.close()
      accounts.db.close()
    },
  }
}
