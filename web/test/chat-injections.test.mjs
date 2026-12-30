import assert from 'node:assert/strict'
import { test } from 'node:test'
import { apiFetch, fixture } from './fixture.mjs'

test('Imported prompts require manual acceptance and stay independent of the client and plugin lifetime', async (t) => {
  const { page, base, post } = await fixture(t)
  const actor = await post('/characters', { name: 'Guide' })
  const history = [
    {
      chat_metadata: {
        script_injects: {
          sky: { value: 'Moonlight', position: 0, depth: 4, role: 0, scan: false },
          blocked: { value: 'filtered', filter: '{: /send ignored :}' },
        },
      },
    },
    { name: 'Guide', mes: 'Hello', is_user: false },
  ]
    .map((r) => JSON.stringify(r))
    .join('\n')
  const chat = await post('/worlds/1/chats', {
    roster: { actors: [actor.id], muted: [] },
    history,
    options: { model: 'compatible/test' },
  })
  const read = async () => (await apiFetch(`${base}/api/worlds/1/chats/${chat.id}/injections`)).json()
  assert.deepEqual((await read()).active, [])
  const open = async () => {
    for (const name of ['写作工具', '命令与快捷回复', '会话注入'])
      await page.getByRole('button', { name, exact: true }).click()
  }
  await page.goto(base)
  await open()
  await page.getByText(/包含不支持的字段/).waitFor()
  await page.getByRole('button', { name: '加入会话' }).click()
  await page.getByLabel('注入正文').fill('Approved')
  await page.getByRole('button', { name: '保存注入' }).click()
  await page.getByRole('dialog').waitFor({ state: 'detached' })
  await page.reload()
  await open()
  assert.equal(await page.getByLabel('注入正文').inputValue(), 'Approved')
  assert.deepEqual((await read()).pending, [{ id: 'blocked' }])
})
