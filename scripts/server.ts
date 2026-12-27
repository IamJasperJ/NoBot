import { once } from 'node:events'
import { createServer } from 'node:http'
import { getRequestListener } from '@hono/node-server'
import { DomainError } from '../src/i18n/index.ts'
import { loadPlugins } from '../src/plugins/directory.ts'
import { logFailure, logListening } from '../src/runtime/log.ts'
import { localHost } from '../src/server/access.ts'
import { createApp } from '../src/server/app.ts'

async function start() {
  const dev = process.argv.includes('--dev')
  const host = process.env.NOBOT_HOST || '127.0.0.1'
  const port = Number(process.env.NOBOT_PORT ?? 3210)
  const password = process.env.NOBOT_PASSWORD
  const origin = process.env.NOBOT_ORIGIN
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new DomainError('INVALID_SERVER_PORT')
  if (!localHost(host) && (dev || !password || !origin)) throw new DomainError('REMOTE_ACCESS_CONFIG_REQUIRED')

  const backend = createApp(undefined, { password, origin })
  backend.plugins.issues = await loadPlugins(backend.plugins, process.env.NOBOT_PLUGIN_DIR, new Set(['tavern-bridge']))
  const listener = getRequestListener(backend.app.fetch, { overrideGlobalObjects: false })
  const server = createServer((req, res) => {
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('X-Frame-Options', 'DENY')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    )
    void listener(req, res)
  })

  let stopping = false
  async function stop() {
    if (stopping) return
    stopping = true
    server.close()
    server.closeAllConnections()
    try {
      await backend.close()
    } catch (error) {
      logFailure({ event: 'server.shutdown_failed' }, error)
      process.exitCode = 1
    }
  }

  try {
    server.listen(port, host)
    await once(server, 'listening')
    const address = server.address()
    const listenPort = address && typeof address === 'object' ? address.port : port
    const hostname = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
    logListening(origin || `http://${hostname}:${listenPort}`)
  } catch (error) {
    await stop()
    throw error
  }
  server.on('error', (error) => logFailure({ event: 'server.error' }, error))
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
}

try {
  await start()
} catch (error) {
  logFailure({ event: 'server.start_failed' }, error)
  process.exitCode = 1
}
