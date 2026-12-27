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
