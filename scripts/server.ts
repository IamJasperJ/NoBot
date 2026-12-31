import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { getRequestListener } from '@hono/node-server'
import { serveStatic } from '@hono/node-server/serve-static'
import { createDownloader } from '../src/imports/remote.ts'
import { logFailure, logListening } from '../src/runtime/log.ts'
import { createApp } from '../src/server/app.ts'
import { setDataDirectory } from '../src/storage/database.ts'
import { serverOptions, usage } from './options.ts'

async function watchWeb(root: string) {
  const { build } = await import('vite')
  const watcher = await build({ root, build: { watch: {} } })
  if (!('on' in watcher)) throw new Error('Vite did not start in watch mode.')
  // Wait for the first build before listening so a clean checkout serves its first request successfully.
  await new Promise<void>((resolve, reject) => {
    watcher.on('event', (event) => {
      if (event.code === 'END') resolve()
      if (event.code === 'ERROR') reject(event.error)
    })
  }).catch(async (error) => {
    await watcher.close()
    throw error
  })
  return watcher
}

async function start() {
  const options = serverOptions(process.argv.slice(2))
  if (!options) return console.info(usage)
  const { dev, host, port, dataDir, pluginDir, origins, imports } = options
  const downloader = createDownloader(imports)
  if (dataDir) setDataDirectory(dataDir)
  const root = join(import.meta.dirname, '../web')
  const dist = join(root, 'dist')
  const watcher = dev ? await watchWeb(root) : undefined
  const backend = createApp({ origins, downloader, pluginDir })
  if (existsSync(join(dist, 'index.html'))) {
    const files = serveStatic({
      root: dist,
      onFound: (_, c) => {
        if (c.req.path.startsWith('/assets/')) c.header('Cache-Control', 'public, max-age=31536000, immutable')
        else c.header('Cache-Control', 'no-cache')
      },
    })
    backend.app.get('/', files)
    backend.app.get('/favicon.svg', files)
    backend.app.get('/assets/*', files)
    backend.app.get('/licenses/*', files)
  } else {
    backend.app.get('/', (c) => c.text('The web client is missing. Run npm run build and restart NoBot.', 503))
  }
  const listener = getRequestListener(backend.app.fetch, { overrideGlobalObjects: false })
  const server = createServer((req, res) => {
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('X-Frame-Options', 'DENY')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:; media-src 'self'; connect-src 'self'; frame-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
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
      await watcher?.close()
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
    logListening(origins[0] ?? `http://${hostname}:${listenPort}`)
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
