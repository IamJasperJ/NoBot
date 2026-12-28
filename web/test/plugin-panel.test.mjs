import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { apiFetch, fixture } from './fixture.mjs'

const manifest = {
  apiVersion: 1,
  id: 'palette',
  name: '调色板',
  version: '1.0',
  settings: [
    { key: 'color', type: 'text', label: '颜色', default: 'red' },
    { key: 'privateValue', type: 'text', label: '保留项', default: 'not-shared' },
  ],
}

const html = `<output></output>
<button id="blue">Blue</button>
<button id="other">Other</button>
<script>
NoBot.onState(({values}) => {
  document.querySelector('output').textContent=JSON.stringify(values)
})
document.getElementById('blue').onclick=()=>NoBot.patch({color:'blue'})
document.getElementById('other').onclick=()=>NoBot.patch({privateValue:'no'})
</script>`

async function setup(t) {
  const app = await fixture(t, undefined, async (root) => {
    const dir = join(root, manifest.id)
    await mkdir(dir)
    await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest))
    await writeFile(
      join(dir, 'index.mjs'),
      `export function activate({panel}) { panel(${JSON.stringify({ title: '打开调色板', html, fields: ['color'] })}) }`,
    )
  })
  const set = (enabled, revision) => app.post('/plugins/palette', { enabled, revision, values: {} }, 'PUT')
  const list = async () => (await (await apiFetch(`${app.base}/api/plugins`)).json())[0]
  return { ...app, set, list }
}

test('Only enabled panels serve HTML to an iframe, scoped to the saved revision', async (t) => {
  const { base, set, list } = await setup(t)
  const get = (revision) =>
    apiFetch(`${base}/api/plugins/palette/panel/${revision}`, { headers: { 'Sec-Fetch-Dest': 'iframe' } })
  assert.equal((await get(0)).status, 400)
  const enabled = await set(true, 0)
  assert.deepEqual(enabled.panel, { title: '打开调色板', fields: ['color'] })
  assert.doesNotMatch(JSON.stringify(await list()), /NoBot\.patch/)
  assert.equal((await get(0)).status, 409)
  assert.equal((await apiFetch(`${base}/api/plugins/palette/panel/1`)).status, 404)
  const result = await get(1)
  assert.equal(result.status, 200)
  assert.match(result.headers.get('content-security-policy'), /sandbox allow-scripts;/)
  assert.match(result.headers.get('content-security-policy'), /frame-ancestors 'self'/)
  assert.match(await result.text(), /NoBot\.patch/)
  await set(false, 1)
  assert.equal((await list()).panel, undefined)
  assert.equal((await get(1)).status, 400)
})

test('A local panel runs only on demand and shares validated drafts without exposing the main document', async (t) => {
  const { base, page, set, list } = await setup(t)
  await set(true, 0)
  await page.goto(base)
  const button = (name) => page.getByRole('button', { name, exact: true })
  await page.locator('nav').getByRole('button', { name: '插件', exact: true }).click()
  await button('打开调色板').waitFor()
  const frame = page.frameLocator('iframe[title="打开调色板"]')
  const color = page.getByRole('textbox', { name: '颜色' })
  assert.equal(await page.locator('iframe').count(), 0)
  await button('打开调色板').click()
  await frame.getByText('{"color":"red"}', { exact: true }).waitFor()
  assert.equal(
    await frame.locator('body').evaluate(() => {
      try {
        return !!parent.document
      } catch {
        return false
      }
    }),
    false,
  )
  assert.equal(
    await frame.locator('body').evaluate(async () => {
      try {
        await fetch('/api/health')
        return true
      } catch {
        return false
      }
    }),
    false,
  )
  await color.fill('green')
  await frame.getByText('{"color":"green"}', { exact: true }).waitFor()
  await frame.locator('#other').click()
  await page.getByText('插件界面请求修改未授权或无效的设置。').waitFor()
  assert.equal(await page.getByRole('textbox', { name: '保留项' }).inputValue(), 'not-shared')
  await frame.locator('#blue').click()
  await frame.getByText('{"color":"blue"}', { exact: true }).waitFor()
  assert.equal(await color.inputValue(), 'blue')
  assert.equal((await list()).values.color, 'red')
  await button('关闭插件界面').click()
  assert.equal(await page.locator('iframe').count(), 0)
  await button('保存修改').click()
  await page.getByText('插件设置已保存', { exact: true }).waitFor()
  assert.equal((await list()).values.color, 'blue')
})
test('Live panels observe approved editor and DOM commits only while running', async (t) => {
  const body = `<output>ready</output><script>
 for(const name of ['editor.input','editor.focus','panel.changed','message.rendered'])NoBot.on(name,data=>{
    const row=document.createElement('p')
    row.textContent=name+JSON.stringify(data)
    document.body.append(row)
 })
 </script>`
  const { page, base, post } = await fixture(t, undefined, async (root) => {
    const dir = join(root, manifest.id)
    await mkdir(dir)
    await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest))
    await writeFile(
      join(dir, 'index.mjs'),
      `export function activate({panel}){panel(${JSON.stringify({ title: 'Events', html: body, events: ['editor.input', 'panel.changed', 'message.rendered'] })})}`,
    )
  })
  const a = await post('/characters', { name: 'N', greeting: 'Private greeting' })
  await post('/worlds/1/chats', { roster: { actors: [a.id], muted: [] }, options: {} })
  await post('/plugins/palette', { revision: 0, enabled: true, values: {} }, 'PUT')
  await page.goto(base)
  const button = (name) => page.getByRole('button', { name, exact: true })
  await page.locator('nav').getByRole('button', { name: '插件', exact: true }).click()
  await button('在聊天中运行').click()
  const dialog = page.getByRole('dialog')
  await dialog.getByText(/message.rendered/).waitFor()
  await dialog.getByRole('button', { name: '运行', exact: true }).click()
  const frame = page.frameLocator('.live-plugins iframe')
  await frame.getByText('ready').waitFor()
  await page.getByLabel('消息草稿', { exact: true }).fill('Private text')
  await frame.getByText(/editor.input.*composer/).waitFor()
  await page.locator('article').first().getByRole('button', { name: '编辑消息' }).click()
  await page.getByRole('textbox', { name: '编辑消息' }).fill('Draft only')
  await frame.getByText(/editor.input.*message/).waitFor()
  await page.locator('article').first().getByRole('button', { name: '取消', exact: true }).click()
  await frame.getByText(/message.rendered/).waitFor()
  await page.locator('nav').getByRole('button', { name: '用户设置' }).click()
  await frame.getByText(/panel.changed.*prefs/).waitFor()
  assert.doesNotMatch(await frame.locator('body').innerText(), /editor\.focus|Private|Draft only/)
  await button('结束运行').click()
  assert.equal(await page.locator('.live-plugins iframe').count(), 0)
})
