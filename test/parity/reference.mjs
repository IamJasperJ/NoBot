import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join, resolve } from 'node:path'

// Point ST_REFERENCE_DIR at an isolated SillyTavern 1.20.2 installation with dependencies,
// then run npm run test:parity. Both apps use disposable data and the same loopback model.
export async function reference(t, { dir, browser }) {
  const root = resolve(process.env.ST_REFERENCE_DIR ?? 'reference/package')
  const read = async (file) => JSON.parse(await readFile(join(root, file), 'utf8'))
  assert.equal((await read('package.json')).version, '1.20.2')
  const data = join(dir, 'reference')
  const home = join(data, 'default-user')
  await mkdir(home, { recursive: true })
  const defaults = await read('default/content/settings.json')
  await writeFile(join(home, 'settings.json'), JSON.stringify({ ...defaults, firstRun: false, main_api: 'openai' }))
  const socket = createServer()
  socket.listen(0, '127.0.0.1')
  await once(socket, 'listening')
  const { port } = socket.address()
  await new Promise((resolve) => socket.close(resolve))
  const origin = `http://127.0.0.1:${port}`
  const child = spawn(
    process.execPath,
    [
      'server.js',
      '--port',
      String(port),
      '--browserLaunchEnabled=false',
      '--listen=false',
      '--configPath',
      join(dir, 'reference.yaml'),
      '--dataRoot',
      data,
    ],
    { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] },
  )
  const ready = Promise.withResolvers()
  let log = ''
  const capture = (chunk) => {
    log = (log + chunk).slice(-3500)
    if (log.includes('SillyTavern is listening on')) ready.resolve()
  }
  child.stdout.on('data', capture)
  child.stderr.on('data', capture)
  child.on('error', ready.reject)
  child.on('exit', (code) => ready.reject(Error(`Reference exited ${code}: ${log}`)))
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exit = once(child, 'exit')
      child.kill()
      await exit
    }
  })
  const timeout = setTimeout(() => ready.reject(Error(`Reference startup timed out: ${log}`)), 90000)
  try {
    await ready.promise
  } finally {
    clearTimeout(timeout)
  }
  const page = await browser.newPage({ locale: 'en-US', serviceWorkers: 'block' })
  page.on('pageerror', (error) => t.diagnostic(error.message.slice(0, 300)))
  await page.route('**/*', (route) =>
    new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
  )
  await page.goto(origin, { waitUntil: 'domcontentloaded' })
  await page.waitForFunction(
    () => window.SillyTavern?.getContext?.() && document.querySelector('#settings_preset_openai')?.options?.length >= 1,
    null,
    { timeout: 30000 },
  )
  await page.evaluate(
    () =>
      new Promise((resolve) => {
        const ctx = window.SillyTavern.getContext()
        ctx.eventSource.on(ctx.eventTypes.APP_READY, resolve)
      }),
  )
  return page
}

export async function configure(page, modelURL, card) {
  return page.evaluate(
    async ({ modelURL, card }) => {
      const s = await import('/script.js')
      const { oai_settings: cfg } = await import('/scripts/openai.js')
      const { power_user: p } = await import('/scripts/power-user.js')
      $('#main_api').val('openai').trigger('change')
      cfg.bind_preset_to_connection = false
      s.setUserName('User', { toastPersonaNameChange: false })
      const form = new FormData()
      form.append('avatar', new File([JSON.stringify(card)], 'character.json', { type: 'application/json' }))
      form.append('file_type', 'json')
      form.append('user_name', 'User')
      const r = await fetch('/api/characters/import', {
        method: 'POST',
        headers: s.getRequestHeaders({ omitContentType: true }),
        body: form,
      })
      if (!r.ok) throw Error(`Reference import failed ${r.status}`)
      const obj = await r.json()
      await s.getCharacters()
      const id = s.characters.findIndex((x) => x.avatar === `${obj.file_name}.png`)
      if (id < 0) throw Error('Missing imported character')
      s.setCharacterId(undefined)
      await s.selectCharacterById(id)
      p.persona_description = ''
      Object.assign(cfg, {
        chat_completion_source: 'custom',
        custom_url: modelURL,
        custom_model: 'test',
        stream_openai: true,
        openai_max_context: 8192,
        openai_max_tokens: 512,
      })
      s.setOnlineStatus('test')
      if (s.main_api !== 'openai' || cfg.custom_url !== modelURL)
        throw Error(`Reference settings changed ${s.main_api} ${cfg.custom_url}`)
      const {
        prompts,
        prompt_order,
        new_chat_prompt,
        names_behavior,
        squash_system_messages,
        openai_max_context,
        openai_max_tokens,
      } = cfg
      return {
        prompts,
        prompt_order,
        new_chat_prompt,
        names_behavior,
        squash_system_messages,
        openai_max_context,
        openai_max_tokens,
      }
    },
    { modelURL, card },
  )
}

export function guideCard() {
  return {
    spec: 'chara_card_v2',
    spec_version: '2.0',
    data: {
      name: 'Guide',
      description: 'Profile marker',
      creator: '',
      creator_notes: '',
      tags: [],
      personality: '',
      scenario: '',
      first_mes: 'Greeting marker',
      mes_example: '',
      alternate_greetings: [],
      character_version: '',
      system_prompt: '',
      post_history_instructions: '',
      extensions: {},
    },
  }
}
