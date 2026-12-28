import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { apiFetch, fixture } from './fixture.mjs'

async function prepare(root) {
  const id = 'tavern-bridge'
  const folder = join(root, id)
  await mkdir(folder)
  await writeFile(join(folder, 'manifest.json'), JSON.stringify({ id, apiVersion: 1, name: 'Helper', version: '1' }))
  const panel = {
    title: 'Helper',
    start: 'preset',
    permissions: ['preset.read', 'messages.read'],
    filters: ['dialogue'],
    html: `<output></output><script>
    NoBot.onState(async(state)=>{
      if (window.started) return
      window.started=true
      const {result}=await NoBot.data('preset.read',{scripts:true})
      const script=result.scripts[0]
      document.querySelector('output').textContent=script.name
      NoBot.prepare(({text})=>({text:script.content+text}))
      NoBot.ready()
    })
    </script>`,
  }
  await writeFile(join(folder, 'index.mjs'), `export function activate({panel}){panel(${JSON.stringify(panel)})}`)
}

test('Enabling a preset panel follows the selected chat and world, including the first turn and safe mode', async (t) => {
  const { page, post, base } = await fixture(t, undefined, prepare)
  const preset = (name) =>
    post('/prompt-presets/import', {
      source: {
        name,
        main_prompt: 'Scene',
        extensions: {
          tavern_helper: {
            scripts: [
              { type: 'script', name: 'skip', enabled: false, content: 'off' },
              { type: 'script', name, enabled: true, content: `${name}/` },
            ],
          },
        },
      },
    })
  const first = await preset('first')
  const second = await preset('second')
  const world = await (await apiFetch(`${base}/api/worlds/1`)).json()
  await post('/worlds/1/prompt-preset', { preset: first.id, updatedAt: world.world.updatedAt }, 'PUT')
  await post('/worlds/1/chats', { roster: { actors: [], muted: [] }, options: { model: 'compatible/demo' } })
  const nav = (name) => page.locator('nav').getByRole('button', { name, exact: true }).click()
  const frame = page.frameLocator('.live-plugins iframe')
  const started = (name) => frame.getByText(name, { exact: true }).waitFor({ state: 'attached' })
  const enabled = page.getByRole('checkbox', { name: '启用插件' })
  const reads = []
  page.on('request', (req) => {
    if (req.url().endsWith('/data') && req.postDataJSON().args.scripts) reads.push(req.url())
  })
  await page.goto(base)
  await nav('插件')
  assert.equal(await page.locator('.live-plugins iframe').count(), 0)
  await enabled.check()
  await started('first')
  assert.equal(await page.getByRole('button', { name: '在聊天中运行' }).count(), 0)
  await nav('生成设置')
  const binding = page.getByRole('combobox', { name: '本会话预设' })
  await binding.selectOption(second.id)
  await started('second')
  await binding.selectOption('tavern')
  await page.locator('.live-plugins iframe').waitFor({ state: 'detached' })
  await binding.selectOption('')
  await started('first')
  assert.equal(reads.length, 3)
  await page.goto(`${base}/?safe=1`)
  await page.getByLabel('消息草稿').waitFor()
  assert.equal(await page.locator('.live-plugins iframe').count(), 0)
  assert.equal(reads.length, 3)

  // Delay discovery until after the first submission. An early send must not bypass the script.
  const hold = Promise.withResolvers()
  await page.route('**/api/plugins', async (route) => {
    await hold.promise
    await route.continue()
  })
  await page.goto(base)
  await page.getByLabel('消息草稿').fill('hello')
  const projected = page.waitForRequest((r) => r.url().endsWith('/runs'))
  await page.getByRole('button', { name: '发送', exact: true }).click()
  hold.resolve()
  const sent = await projected
  assert.equal(sent.postDataJSON().browser.projection.dialogue.text, 'first/hello')
  await started('first')
  await nav('插件')
  await enabled.uncheck()
  await page.locator('.live-plugins iframe').waitFor({ state: 'detached' })
  assert.equal(reads.length, 4)
})

test('A missing lazy plugin bundle keeps the chat and draft mounted and rejects an unfiltered send', async (t) => {
  const { page, base, post } = await fixture(t, undefined, prepare)
  const preset = await post('/prompt-presets/import', {
    source: {
      name: 'With scripts',
      main_prompt: 'Scene',
      extensions: { tavern_helper: { scripts: [{ type: 'script', name: 'test', enabled: true, content: 'ok' }] } },
    },
  })
  await post('/plugins/tavern-bridge', { revision: 0, enabled: true, values: {} }, 'PUT')
  await post('/worlds/1/chats', { roster: { actors: [], muted: [] }, options: { model: 'compatible/demo' } })
  const runs = []
  page.on('request', (r) => {
    if (r.url().endsWith('/runs')) runs.push(r.method())
  })
  await page.route('**/assets/LivePanels-*.js', (r) => r.fulfill({ status: 404 }))
  await page.goto(base)
  const draft = page.getByLabel('消息草稿')
  await draft.fill('keep this line')
  await page.locator('nav').getByRole('button', { name: '生成设置' }).click()
  const binding = page.getByRole('combobox', { name: '本会话预设' })
  await binding.selectOption(preset.id)
  await page.locator('.section-error').getByRole('button', { name: '重新加载' }).waitFor()
  assert.equal(await draft.inputValue(), 'keep this line')
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: '发送', exact: true }).click()
  await page.locator('.toast').filter({ hasText: '插件面板加载失败。' }).waitFor({ timeout: 4000 })
  await page.getByRole('button', { name: '发送', exact: true }).waitFor()
  assert.deepEqual(runs, [])
  assert.equal(await draft.inputValue(), 'keep this line')
  await page.locator('nav').getByRole('button', { name: '生成设置' }).click()
  await binding.selectOption('tavern')
  await page.locator('.section-error').waitFor({ state: 'detached' })
  assert.equal(await draft.inputValue(), 'keep this line')
})
