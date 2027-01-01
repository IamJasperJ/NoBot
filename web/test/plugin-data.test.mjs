import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { apiFetch, fixture } from './fixture.mjs'

test('A live plugin needs read grants, separate write confirmation and loses access on close', async (t) => {
  const html = `<button id="read">Read</button><button id="ask">Write</button><output></output>
    <script>
      const out=document.querySelector('output')
      document.querySelector('#read').onclick=async()=>{
        try {await NoBot.data('messages.read');out.textContent='unexpected'}catch{out.textContent='denied'}
      }
      document.querySelector('#ask').onclick=async()=>{
        try{await NoBot.data('variables.write',[{name:'score',value:'7'}]);out.textContent='saved'}
        catch{out.textContent='rejected'}
      }
    </script>`
  const { base, page, post } = await fixture(t, undefined, async (root) => {
    const dir = join(root, 'reader')
    await mkdir(dir)
    await writeFile(
      join(dir, 'manifest.json'),
      JSON.stringify({ id: 'reader', name: 'Reader', version: '1', apiVersion: 1 }),
    )
    await writeFile(
      join(dir, 'index.mjs'),
      `export function activate({panel}){panel(${JSON.stringify({ title: 'Read', permissions: ['messages.read', 'variables.write'], html })})}`,
    )
  })
  const actor = await post('/characters', { name: 'A', greeting: 'private test' })
  const chat = await post('/worlds/1/chats', { roster: { actors: [actor.id], muted: [] }, options: {} })
  await post('/plugins/reader', { enabled: true, revision: 0, values: {} }, 'PUT')
  const button = (name, scope = page) => scope.getByRole('button', { name, exact: true })
  const dialog = page.getByRole('dialog')
  const frame = page.frameLocator('.live-plugins iframe')
  const variables = async () =>
    (await (await apiFetch(`${base}/api/worlds/1/chats/${chat.id}/variables`)).json()).entries
  await page.goto(base)
  await button('插件', page.locator('nav')).click()
  await button('在聊天中运行').click()
  const choices = dialog.getByRole('checkbox')
  await choices.first().waitFor()
  assert.equal(await dialog.locator('input:checked').count(), 0)
  await dialog.getByLabel('修改会话共享变量').check()
  await button('运行', dialog).click()
  await button('Read', frame).click()
  await frame.getByText('denied').waitFor()
  await button('Write', frame).click()
  await button('取消', dialog).click()
  await frame.getByText('rejected').waitFor()
  assert.deepEqual(await variables(), [])
  await button('Write', frame).click()
  const grant = page.waitForResponse((res) => res.url().endsWith('/grants') && res.request().method() === 'POST')
  await button('允许本次修改', dialog).click()
  const { token } = await (await grant).json()
  assert.ok(token)
  await frame.getByText('saved').waitFor()
  assert.deepEqual(await variables(), [{ characterId: null, name: 'score', value: '7' }])
  const revoked = page.waitForResponse((res) => res.url().endsWith('/grants') && res.request().method() === 'DELETE')
  await button('结束运行').click()
  assert.equal((await revoked).status(), 200)
})

test('An opt-in native inspector keeps its frame across tabs and batches only subscribed resources', async (t) => {
  const panel = {
    title: 'Journey',
    sidebar: true,
    api: 'native',
    permissions: ['variables.read', 'books.read', 'messages.read'],
    subscriptions: ['variables', 'books'],
    html: `<button>start</button><script>
 NoBot.initialize().then(()=>{const btn=document.querySelector('button');btn.textContent=typeof window.TavernHelper;btn.onclick=()=>{btn.textContent='kept'}})
 </script>`,
  }
  const { page, base, post } = await fixture(t, undefined, async (root) => {
    const dir = join(root, 'travel')
    await mkdir(dir)
    await writeFile(
      join(dir, 'manifest.json'),
      JSON.stringify({
        id: 'travel',
        version: '1',
        name: 'Travel',
        apiVersion: 1,
        requires: ['panel.snapshot', 'panel.sidebar'],
      }),
    )
    await writeFile(join(dir, 'index.mjs'), `export function activate({panel}){panel(${JSON.stringify(panel)})}`)
  })
  await post('/plugins/travel', { revision: 0, enabled: true, values: {} }, 'PUT')
  await post('/worlds/1/chats', { roster: { actors: [], muted: [] }, options: {} })
  const calls = []
  page.on('request', (r) => {
    if (/\/travel\/(snapshot|data)$/.test(r.url())) calls.push(r.postDataJSON().keys ?? r.postDataJSON().op)
  })
  const button = (name, scope = page) => scope.getByRole('button', { name, exact: true })
  await page.goto(base)
  await button('插件', page.locator('nav')).click()
  await page.getByText('运行诊断', { exact: true }).click()
  await page.getByText('activate', { exact: true }).waitFor()
  await button('在聊天中运行').click()
  const dialog = page.getByRole('dialog')
  for (const box of await dialog.getByRole('checkbox').all()) await box.check()
  await button('运行', dialog).click()
  const slot = page.frameLocator('.plugin-slot iframe')
  await button('undefined', slot).click()
  await button('概览').click()
  await button('Journey').click()
  await button('kept', slot).waitFor()
  await button('变量', page.locator('nav')).click()
  await button('信息追踪', page.locator('nav')).click()
  await button('kept', slot).waitFor()
  assert.deepEqual(calls, [['variables', 'books']])
  await button('结束运行').click()
  await page.locator('.plugin-slot iframe').waitFor({ state: 'detached' })
})
