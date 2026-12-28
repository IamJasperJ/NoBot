import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { apiFetch, fixture } from './fixture.mjs'

async function prepare(root) {
  const dir = join(root, 'sheet')
  await mkdir(dir)
  const manifest = { id: 'sheet', apiVersion: 1, name: 'Sheet', version: '1', assets: ['app.js'] }
  const panel = {
    title: 'Floating sheet',
    entry: 'app.js',
    floating: true,
    permissions: ['messages.read', 'messages.write'],
    html: '<button style="position:fixed;top:90px;right:24px">Wait</button>',
  }
  const script = `
    /*${'x'.repeat(520 * 1024)}*/
    const button=document.querySelector('button')
    const {chat,eventSource,eventTypes,saveChat}=await NoBot.loadChat()
    function draw() {button.textContent=chat.at(-1).mes+' / '+chat.at(-1).swipe_id}
    draw()
    eventSource.on(eventTypes.MESSAGE_SWIPED,draw)
    button.onclick=async()=>{
      chat.at(-1).mes='Updated'
      await saveChat()
      draw()
    }
  `
  await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest))
  await writeFile(join(dir, 'index.mjs'), `export function activate({panel}){panel(${JSON.stringify(panel)})}`)
  await writeFile(join(dir, 'app.js'), script)
}
test('Floating modules have no host chrome, leave chat clickable and save only the selected swipe', async (t) => {
  const { page, post, base } = await fixture(t, undefined, prepare)
  const history = [
    { is_user: true, name: 'Me', mes: 'Start' },
    { is_user: false, name: 'Guide', mes: 'Two', swipe_id: 1, swipes: ['One', 'Two'] },
  ]
    .map((x) => JSON.stringify(x))
    .join('\n')
  const actor = await post('/characters', { name: 'Guide' })
  const chat = await post('/worlds/1/chats', {
    roster: { actors: [actor.id], muted: [] },
    history,
    swipes: true,
    options: {},
  })
  const read = async () =>
    (await (await apiFetch(`${base}/api/worlds/1/chats/${chat.id}`)).json()).messages.at(-1).content
  const view = await post('/plugins/sheet', { enabled: true, revision: 0, values: {} }, 'PUT')
  assert.ok(JSON.stringify(view).length < 1500)
  const button = (name, scope = page) => scope.getByRole('button', { name, exact: true })
  await page.goto(base)
  const plugins = button('插件', page.locator('nav'))
  await plugins.click()
  await button('在聊天中运行').click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('读取当前分支的公开对话').check()
  await dialog.getByLabel('修改当前分支的消息').check()
  await button('运行', dialog).click()
  const frame = page.frameLocator('iframe[title="Floating sheet"]')
  await button('Two / 1', frame).waitFor()
  assert.equal(await page.locator('.plugin-surface iframe').count(), 0)
  await page.getByLabel('消息草稿').click()
  await button('上一版').click()
  await button('One / 0', frame).click()
  assert.equal(await read(), 'One')
  await button('允许本次修改', dialog).click()
  await button('Updated / 0', frame).waitFor()
  assert.equal(await read(), 'Updated')
  await button('下一版').click()
  await button('Two / 1', frame).waitFor()
  assert.equal(await read(), 'Two')
  await plugins.click()
  await button('结束运行').click()
  await page.locator('iframe[title="Floating sheet"]').waitFor({ state: 'detached' })
})
