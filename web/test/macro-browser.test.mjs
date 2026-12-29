import assert from 'node:assert/strict'
import { test } from 'node:test'
import { apiFetch, fixture } from './fixture.mjs'

test('The macro browser searches and copies examples and previews the current player without generating or writing', async (t) => {
  const { page, base, post } = await fixture(t)
  const actor = await post('/characters', { name: 'Ada', greeting: 'First line' })
  const player = await post('/characters', { name: 'Lin' })
  const chat = await post('/worlds/1/chats', {
    roster: { actors: [actor.id], player: player.id, muted: [] },
    options: {},
  })
  const get = async () => (await (await apiFetch(`${base}/api/resume`)).json()).chat
  const before = await get()
  const sent = []
  page.on('request', (req) => {
    if (req.method() !== 'GET' && new URL(req.url()).pathname.includes(`/chats/${chat.id}/`))
      sent.push(new URL(req.url()).pathname)
  })
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
  await page.goto(base)
  await page.locator('nav').getByRole('button', { name: '生成设置', exact: true }).click()
  const panel = page.locator('aside.panel')
  await panel.getByText('宏浏览器', { exact: true }).click()
  await panel.getByLabel('搜索宏').fill('swipe')
  const list = panel.getByLabel('宏列表')
  await list.selectOption('{{currentSwipeId}}')
  const template = panel.getByLabel('宏模板')
  assert.equal(await template.inputValue(), '{{currentSwipeId}}')
  await panel.getByRole('button', { name: '复制宏' }).click()
  await panel.getByText('已复制宏', { exact: true }).waitFor()
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), '{{currentSwipeId}}')
  await template.fill('{{user}}/{{char}}/{{lastMessage}}/{{currentSwipeId}}/{{setvar::x::1}}')
  assert.deepEqual(sent, [])
  await panel.getByRole('button', { name: '预览宏' }).click()
  const rendered = panel.getByLabel('宏结果')
  await rendered.waitFor()
  assert.equal(await rendered.inputValue(), 'Lin/Ada/First line/1/{{setvar::x::1}}')
  assert.deepEqual(sent, [`/api/worlds/1/chats/${chat.id}/macro-preview`])
  assert.deepEqual(await get(), before)
})

test('Account macro examples preview typed and encoded values without changing account or chat state', async (t) => {
  const { page, base, post } = await fixture(t)
  const chat = await post('/worlds/1/chats', { roster: { actors: [], muted: [] }, options: {} })
  const path = `/worlds/1/chats/${chat.id}/variables/global`
  const read = async () => (await apiFetch(`${base}/api${path}`)).json()
  for (const [name, value] of Object.entries({ hero: { hp: 17 }, items: '["torch"]', score: 0 })) {
    const { revision, token } = await read()
    await post(path, { revision, token, patch: { name, value } }, 'PUT')
  }
  const before = await read()
  await page.goto(base)
  await page.locator('nav').getByRole('button', { name: '生成设置', exact: true }).click()
  const panel = page.locator('aside.panel')
  await panel.getByText('宏浏览器', { exact: true }).click()
  await panel.getByLabel('搜索宏').fill('账号变量')
  const list = panel.getByLabel('宏列表')
  await list.selectOption('{{getglobalvarkey::hero::hp}}')
  const template = panel.getByLabel('宏模板')
  assert.equal(await template.inputValue(), '{{getglobalvarkey::hero::hp}}')
  await panel.getByText('账号变量在本账号的会话间共享。模板只能读取，不能写入。').waitFor()
  await template.fill(
    '{{getglobalvarkey::hero::hp}}/{{getglobalvarindex::items::0}}/{{hasglobalvar::score}}/{{globalvarexists::absent}}/{{$score ?? 2}}/{{$score || 5}}/{{$score++}}',
  )
  await panel.getByRole('button', { name: '预览宏' }).click()
  const result = panel.getByLabel('宏结果')
  await result.waitFor()
  assert.equal(await result.inputValue(), '17/torch/true/false/0/5/{{$score++}}')
  assert.deepEqual(await read(), before)
})

test('The browser reports the actual compact layout and loaded history window after paging', async (t) => {
  const { page, base, post } = await fixture(t)
  const actor = await post('/characters', { name: 'Guide' })
  await post('/worlds/1/chats', {
    roster: { actors: [actor.id], muted: [] },
    options: {},
    history: Array.from({ length: 64 }, (_, i) =>
      JSON.stringify({ name: 'Guide', is_user: false, mes: `Line ${i}` }),
    ).join('\n'),
  })
  await page.setViewportSize({ width: 390, height: 810 })
  await page.goto(base)
  const panel = page.locator('aside.panel')
  async function inspect() {
    await page.locator('nav').getByRole('button', { name: '生成设置', exact: true }).click()
    await panel.getByText('宏浏览器', { exact: true }).click()
    await panel.getByLabel('宏模板').fill('{{isMobile}}/{{firstDisplayedMessageId}}')
    await panel.getByRole('button', { name: '预览宏' }).click()
    const result = panel.getByLabel('宏结果')
    await result.waitFor()
    return result.inputValue()
  }
  assert.equal(await inspect(), 'true/4')
  await page.getByRole('button', { name: '关闭面板', exact: true }).click()
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.getByRole('button', { name: '加载更早的消息' }).click()
  await page.locator('article[data-id]').filter({ hasText: 'Line 0' }).waitFor()
  assert.equal(await inspect(), 'false/0')
})
