import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { access, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'

const root = fileURLToPath(new URL('../../', import.meta.url))

async function listening(child) {
  let errors = ''
  child.stderr.on('data', (chunk) => {
    errors += chunk
  })
  for await (const line of createInterface({ input: child.stdout })) {
    const entry = JSON.parse(line)
    if (entry.event === 'server.listening') return entry.origin
  }
  throw new Error(`Test server failed to start. ${errors}`)
}

const sessions = new Map()

export function apiFetch(url, init = {}) {
  const origin = new URL(url).origin
  const session = sessions.get(origin)
  if (!session) throw new Error('Missing test session')
  return fetch(url, { ...init, headers: { ...init.headers, ...session.headers } })
}

export async function fixture(t, completions, preparePlugins, { anonymous = false } = {}) {
  await access(join(root, 'web/dist/index.html'))
  const dir = await mkdtemp(join(tmpdir(), 'nobot-web-'))
  const model = createServer(completions ?? ((_req, res) => res.writeHead(400).end()))
  let app, browser, base
  t.after(async () => {
    sessions.delete(base)
    await browser?.close()
    model.close()
    model.closeAllConnections()
    if (app && app.exitCode === null && app.signalCode === null) {
      const exit = once(app, 'exit')
      app.kill('SIGTERM')
      await exit
    }
    await rm(dir, { recursive: true, force: true })
  })
  model.listen(0, '127.0.0.1')
  await once(model, 'listening')
  // Keep test plugins and credentials separate from the local installation.
  const plugins = join(dir, 'plugins')
  await mkdir(plugins)
  await preparePlugins?.(plugins)
  app = spawn(
    process.execPath,
    ['scripts/server.ts', '--host', '127.0.0.1', '--port', '0', '--data-dir', dir, '--plugin-dir', plugins],
    { cwd: root, env: { HOME: dir }, stdio: ['ignore', 'pipe', 'pipe'] },
  )
  base = await listening(app)
  browser = await chromium.launch({ headless: true })
  const context = await browser.newContext({ locale: 'zh-CN', serviceWorkers: 'block' })
  const page = await context.newPage()
  if (!anonymous) {
    const res = await page.request.post(`${base}/api/access/setup`, {
      headers: { 'x-nobot': '1' },
      data: { username: 'Owner', password: 'isolated-local-test' },
    })
    if (!res.ok()) throw new Error(`Administrator setup failed (${res.status()})`)
    const { session } = await res.json()
    const cookie = (await page.context().cookies(base)).map(({ name, value }) => `${name}=${value}`).join('; ')
    sessions.set(base, { headers: { cookie, 'X-NoBot-Session': session.id }, session })
  }
  async function post(path, body, method = 'POST') {
    const res = await apiFetch(`${base}/api${path}`, {
      method,
      headers: { 'X-NoBot': '1', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    if (!res.ok) throw new Error(`${method} ${path} failed (${res.status}). ${await res.text()}`)
    return res.json()
  }
  if (!anonymous)
    await post(
      '/providers/compatible/key',
      { baseUrl: `http://127.0.0.1:${model.address().port}/v1`, apiKey: 'local-web-test' },
      'PUT',
    )
  page.setDefaultTimeout(10000)
  await page.route('**/*', (route) =>
    new URL(route.request().url()).origin === base ? route.continue() : route.abort(),
  )
  return {
    page,
    base,
    post,
    browser,
    dir,
    session: sessions.get(base)?.session,
    modelURL: `http://127.0.0.1:${model.address().port}/v1`,
  }
}
