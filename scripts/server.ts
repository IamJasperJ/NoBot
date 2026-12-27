import { once } from 'node:events'
import { createServer } from 'node:http'
import { getRequestListener } from '@hono/node-server'
import { createDownloader } from '../src/imports/remote.ts'
import { loadPlugins } from '../src/plugins/directory.ts'
import { logFailure, logListening } from '../src/runtime/log.ts'
import { createApp } from '../src/server/app.ts'
import { setDataDirectory } from '../src/storage/database.ts'
import { serverOptions, usage } from './options.ts'

async function start() {
  const options = serverOptions(process.argv.slice(2))
  if (!options) return console.info(usage)
  const { host, port, dataDir, pluginDir, access, imports } = options
  const downloader = createDownloader(imports)
  if (dataDir) setDataDirectory(dataDir)
  const backend = createApp(undefined, access, downloader)
  backend.plugins.issues = await loadPlugins(backend.plugins, pluginDir, new Set(['tavern-bridge']))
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
    logListening(access.origin || `http://${hostname}:${listenPort}`)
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
