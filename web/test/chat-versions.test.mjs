import assert from 'node:assert/strict'
import { test } from 'node:test'
import { answer } from './confirmation.mjs'
import { apiFetch, fixture } from './fixture.mjs'

async function library(t) {
  const { page, base, post } = await fixture(t)
  const guide = await post('/characters', { name: 'Guide' })
  const chats = '/worlds/1/chats'
  const versions = '/worlds/1/chat-versions'
  const create = (title, lines) =>
    post(chats, {
      roster: { actors: [guide.id], muted: [] },
      options: { title },
      history: lines?.map((mes) => JSON.stringify({ is_user: false, name: guide.name, mes })).join('\n'),
    })
  const get = async (path) => (await apiFetch(`${base}/api${path}`)).json()
  const pane = page.getByRole('complementary', { name: '历史会话', exact: true })
  const button = (name) => pane.getByRole('button', { name, exact: true })
  const list = pane.getByRole('list', { name: '版本列表' })
  const toggle = pane.locator('summary').filter({ hasText: '会话版本' })
  const scope = pane.getByRole('combobox', { name: '版本范围' })
  const open = async () => {
    await page.goto(base)
    await page.getByRole('button', { name: '会话菜单', exact: true }).click()
    await page.getByRole('button', { name: '历史会话', exact: true }).click()
    await toggle.waitFor()
  }
  return { page, post, get, chats, versions, create, pane, button, list, toggle, scope, open }
}

test('Version history is lazy and previews only inert, bounded text before restoring a named copy', async (t) => {
  const { page, get, post, chats, versions, create, pane, button, list, toggle, scope, open } = await library(t)
  const lines = Array.from({ length: 29 }, (_, i) => `Line ${i}`)
  lines.push('<b>Literal markup</b>', 'X'.repeat(4100), 'Original ending')
  const chat = await create('Journey', lines)
  const path = `${chats}/${chat.id}`
  const requests = []
  page.on('request', (request) => {
    if (request.url().includes(versions)) requests.push(new URL(request.url()))
  })
  await page.setViewportSize({ width: 375, height: 740 })
  await open()
  assert.equal(requests.length, 0)
  await toggle.click()
  await pane.getByText('暂无会话版本').waitFor()
  assert.equal(await scope.inputValue(), 'chat')
  assert.equal(requests[0].searchParams.get('chat'), String(chat.id))
  await button('保存当前版本').click()
  const saved = list.getByRole('button', { name: /手动保存/ })
  await saved.waitFor()
  assert.ok(requests.every((url) => url.pathname.endsWith(versions)))
  await saved.click()
  const preview = pane.getByRole('list', { name: '版本预览' })
  await preview.waitFor()
  assert.equal(await preview.getByRole('listitem').count(), 30)
  await pane.getByText(/仅预览当前分支最近 30 条/).waitFor()
  await preview.getByText(/仅显示前 4000 个字符/).waitFor()
  assert.equal(await preview.locator('b, script, iframe').count(), 0)
  await preview.getByText('<b>Literal markup</b>', { exact: true }).waitFor()
  assert.ok(await pane.evaluate((el) => el.scrollWidth <= el.clientWidth))
  const current = await get(path)
  await post(
    `${path}/messages/${current.messages.at(-1).id}`,
    { revision: current.cursor.revision, text: 'New ending' },
    'PATCH',
  )
  const name = pane.getByRole('textbox', { name: '新会话标题', exact: true })
  await name.fill('   ')
  assert.ok(await button('恢复为新会话').isDisabled())
  await name.fill('Recovered journey')
  await button('恢复为新会话').click()
  await pane.waitFor({ state: 'detached' })
  const { chat: copy } = await get('/resume')
  assert.notEqual(copy.cursor.id, chat.id)
  assert.equal(copy.options.title, 'Recovered journey')
  assert.equal(copy.messages.at(-1).content, 'Original ending')
  assert.equal(copy.messages.at(-2).content, lines.at(-2))
  assert.equal((await get(path)).messages.at(-1).content, 'New ending')
})

test('World scope includes deleted chats and purging through a version preserves newer saves and other chats', async (t) => {
  const { page, get, post, chats, versions, create, button, list, toggle, scope, open } = await library(t)
  const save = (chat) => post(`${chats}/${chat.id}/versions`, { revision: chat.revision })
  const old = await create('Archived', ['Previous journey'])
  await save(old)
  const through = await save(old)
  const newer = await save(old)
  const current = await create('Active', ['Current journey'])
  const keep = await save(current)
  await open()
  await button('删除会话 · Archived').click()
  assert.match(await answer(page, '删除会话', '确认删除'), /会话版本/)
  await button('删除会话 · Archived').waitFor({ state: 'detached' })
  await toggle.click()
  await list.waitFor()
  assert.equal(await list.getByRole('button').count(), 1)
  await scope.selectOption('world')
  const choice = list.getByRole('button', { name: new RegExp(`Archived.*会话已删除.*#${through.id} `) })
  await choice.click()
  const purge = button('清理此版本及更早版本')
  await purge.click()
  assert.match(await answer(page, '清理会话版本', '取消'), /无法撤销/)
  assert.equal((await get(versions)).length, 5)
  await purge.click()
  await answer(page, '清理会话版本', '永久清理')
  await list.waitFor()
  assert.equal(await list.getByRole('button').count(), 3)
  const remaining = await get(versions)
  assert.deepEqual(
    remaining.map((entry) => entry.id),
    [remaining[0].id, keep.id, newer.id],
  )
  assert.equal(remaining[0].reason, 'chat')
  await list.getByRole('button', { name: /删除会话前/ }).click()
  await button('恢复为新会话').click()
  await page.locator('#chat').getByText('Previous journey', { exact: true }).waitFor()
  const { chat: restored } = await get('/resume')
  assert.notEqual(restored.cursor.id, old.id)
  assert.equal((await get(`${chats}/${current.id}`)).messages[0].content, 'Current journey')
})
