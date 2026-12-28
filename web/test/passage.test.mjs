import assert from 'node:assert/strict'
import { test } from 'node:test'
import { answer } from './confirmation.mjs'
import { apiFetch, fixture } from './fixture.mjs'

test('World searches page on demand, filter by character and jump directly to earlier dialogue', async (t) => {
  const { page, base, post } = await fixture(t)
  const alice = await post('/characters', { name: 'Alice' })
  const bob = await post('/characters', { name: 'Bob' })
  const target = await post('/worlds/1/chats', {
    roster: { actors: [alice.id], muted: [] },
    options: { title: 'Old journal' },
    history: Array.from({ length: 180 }, (_, i) =>
      JSON.stringify({ is_user: false, name: 'Alice', mes: `Village ${i}${i === 29 ? ' lighthouse' : ''}` }),
    ).join('\n'),
  })
  for (let i = 0; i < 21; i++)
    await post('/worlds/1/chats', { roster: { actors: [bob.id], muted: [] }, options: { title: `Village ${i}` } })
  const searches = []
  const passages = []
  page.on('request', (req) => {
    const url = new URL(req.url())
    if (url.pathname === '/api/worlds/1/search') searches.push(url)
    if (url.pathname.endsWith('/passage')) passages.push(url)
  })
  await page.goto(base)
  const button = (name) => page.getByRole('button', { name, exact: true })
  await button('会话菜单').click()
  await button('历史会话').click()
  await page.getByText('跨会话全文搜索', { exact: true }).click()
  await page.getByLabel('跨会话关键词').fill('Village')
  assert.equal(searches.length, 0)
  await button('全文搜索').click()
  const area = page.locator('details').filter({ hasText: '跨会话全文搜索' })
  await area.getByRole('button', { name: '下一页' }).click()
  await area.getByText('Old journal').waitFor()
  assert.ok(searches[1].searchParams.has('after'))
  await area.getByLabel('过滤角色').selectOption(alice.id)
  await area.getByLabel('跨会话关键词').fill('lighthouse')
  const result = page.waitForResponse('**/worlds/1/search?*')
  await button('全文搜索').click()
  await result
  await area.getByText('Village 29 lighthouse', { exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '匹配消息及上下文' })
  await dialog.locator('[aria-current=location]').filter({ hasText: 'Village 29 lighthouse' }).waitFor()
  assert.equal(searches.at(-1).searchParams.get('character'), alice.id)
  assert.equal(passages.length, 1)
  assert.equal(await dialog.locator('.search-passage').count(), 24)
  const selected = (await (await apiFetch(`${base}/api/resume`)).json()).chat
  assert.equal(selected.cursor.id, target.id)
  assert.equal(selected.cursor.leaf, target.leaf)
})

test('Story checkpoints save a specific line, restore without pruning and retain their branch on rename', async (t) => {
  const { page, base, post } = await fixture(t)
  const chat = await post('/worlds/1/chats', {
    roster: { actors: [], muted: [] },
    options: {},
    history: ['North', 'East', 'West']
      .map((mes) => JSON.stringify({ name: 'Traveler', is_user: true, mes }))
      .join('\n'),
  })
  await page.goto(base)
  const button = (name) => page.getByRole('button', { name, exact: true })
  const lines = page.locator('article[data-id]')
  const dialog = page.getByRole('dialog', { name: '剧情检查点' })
  async function open() {
    await button('会话菜单').click()
    await button('剧情检查点').click()
  }
  await lines.first().getByRole('button', { name: '消息操作' }).click()
  await button('在此设置检查点').click()
  await dialog.getByLabel(/检查点名称/).fill('Depart')
  await button('保存检查点').click()
  await dialog.waitFor({ state: 'hidden' })
  await open()
  await dialog.getByLabel(/检查点名称/).fill('End')
  await button('保存检查点').click()
  await button('重命名检查点 · End').waitFor()
  await button('恢复检查点 · Depart').click()
  await dialog.waitFor({ state: 'hidden' })
  await button('回到刚才的剧情').waitFor()
  await lines.filter({ hasText: 'West' }).waitFor({ state: 'hidden' })
  assert.equal(await lines.count(), 1)
  await open()
  await button('重命名检查点 · End').click()
  await dialog.getByLabel(/检查点名称/).fill('Finish')
  await button('保存名称').click()
  await button('恢复检查点 · Finish').waitFor()
  await button('删除检查点 · Depart').click()
  await answer(page, '删除检查点', '确认')
  await button('恢复检查点 · Finish').click()
  await lines.filter({ hasText: 'West' }).waitFor()
  assert.equal(await lines.count(), 3)
  const marks = await (await apiFetch(`${base}/api/worlds/1/chats/${chat.id}/checkpoints`)).json()
  assert.equal(marks.length, 1)
  assert.equal(marks[0].name, 'Finish')
  const world = await post('/worlds', { name: 'World', description: '', worldTime: null })
  await post(`/worlds/${world.id}/chats`, { roster: { actors: [], muted: [] }, options: {} })
  await page.reload()
  await button('会话菜单').click()
  await button('搜索与收藏').waitFor()
  assert.equal(await button('剧情检查点').count(), 0)
})
