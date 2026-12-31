import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fixture } from './fixture.mjs'

async function setup(t) {
  const { page, base, post } = await fixture(t)
  const second = await page.context().newPage()
  const actor = await post('/characters', { name: 'Guide' })
  const chat = await post('/worlds/1/chats', {
    roster: { actors: [actor.id], muted: [] },
    options: { model: 'compatible/test' },
    history: JSON.stringify({ name: 'Guide', is_user: false, mes: 'First', swipes: ['First', 'Other'], swipe_id: 0 }),
  })
  const path = `/worlds/1/chats/${chat.id}`
  const get = () => post(path, undefined, 'GET')
  const button = (tab, name) => tab.getByRole('button', { name, exact: true })
  const editor = (tab) => tab.getByRole('textbox', { name: '编辑消息', exact: true })
  const review = page.getByRole('dialog', { name: '核对编辑草稿' })
  async function edit(tab, text) {
    await button(tab, '编辑消息').click()
    await editor(tab).fill(text)
  }
  async function sync() {
    const refreshed = page.waitForResponse(
      (r) => r.url().endsWith('/api/resume') && r.request().headers()['if-none-match'],
    )
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
    assert.equal((await refreshed).status(), 200)
    await button(page, '核对草稿').waitFor()
  }
  for (const tab of [page, second]) {
    await tab.goto(base)
    await tab.locator('#chat .prose').filter({ hasText: 'First' }).waitFor()
  }
  return { page, second, button, editor, edit, review, sync, get, chat, path, post }
}

test('The editor cannot adopt another tab’s revision without review, including a public reasoning edit', async (t) => {
  const { page, second, button, editor, edit, review, sync, get } = await setup(t)
  await edit(page, 'Unsent draft')
  await edit(second, 'Saved on the other device')
  await second.locator('.editing summary').click()
  await second.getByRole('textbox', { name: '公开推理片段' }).fill('New public note')
  await editor(second).press('Control+Enter')
  await second.locator('#chat .prose').filter({ hasText: 'Saved on the other device' }).waitFor()
  const patches = []
  page.on('request', (r) => {
    if (r.method() === 'PATCH' && r.url().includes('/messages/')) patches.push(r.postDataJSON())
  })
  await sync()
  assert.equal(await editor(page).count(), 0)
  await button(page, '核对草稿').click()
  assert.equal(await review.getByLabel('最新正文').inputValue(), 'Saved on the other device')
  assert.equal(await review.getByLabel('我的编辑草稿').inputValue(), 'Unsent draft')
  await review.getByText('编辑前的内容').click()
  assert.equal(await review.getByLabel('原始正文').inputValue(), 'First')
  const latest = await get()
  assert.equal(latest.messages.at(-1).content, 'Saved on the other device')
  await button(review, '继续编辑').click()
  assert.equal(await editor(page).inputValue(), 'Unsent draft')
  await page.locator('.editing summary').click()
  assert.equal(await page.getByRole('textbox', { name: '公开推理片段' }).inputValue(), 'New public note')
  assert.deepEqual(patches, [])
  await editor(page).fill('Reviewed')
  await editor(page).press('Control+Enter')
  await page.locator('#chat .prose').filter({ hasText: 'Reviewed' }).waitFor()
  assert.deepEqual(patches, [{ revision: latest.cursor.revision, text: 'Reviewed' }])
  assert.equal((await get()).messages.at(-1).reasoning.text, 'New public note')
})

test('A remote swipe detaches the edit without losing the draft or disabling the composer', async (t) => {
  const { page, second, button, editor, edit, review, sync, get } = await setup(t)
  await edit(page, 'Keep my text')
  await page.locator('.editing summary').click()
  await page.getByRole('textbox', { name: '公开推理片段' }).fill('Keep this note')
  await button(second, '下一版').click()
  await second.locator('#chat .prose').filter({ hasText: 'Other' }).waitFor()
  await sync()
  assert.equal(await editor(page).count(), 0)
  await page.getByLabel('消息草稿').fill('New chat line')
  assert.equal(await button(page, '发送').isDisabled(), false)
  await button(page, '核对草稿').click()
  assert.equal(await review.getByLabel('我的编辑草稿').inputValue(), 'Keep my text')
  assert.equal(await button(review, '继续编辑').count(), 0)
  await review.getByText('公开推理片段').click()
  assert.equal(await review.getByLabel('公开推理片段').inputValue(), 'Keep this note')
  await button(review, '关闭').click()
  await button(page, '上一版').click()
  await page.locator('#chat .prose').filter({ hasText: 'First' }).waitFor()
  await button(page, '核对草稿').click()
  await button(review, '继续编辑').click()
  assert.equal(await editor(page).inputValue(), 'Keep my text')
  await editor(page).press('Escape')
  assert.equal((await get()).messages.at(-1).content, 'First')
  assert.equal(await page.getByLabel('消息草稿').inputValue(), 'New chat line')
})

test('A stale save before foreground sync keeps the local draft after HTTP 409', async (t) => {
  const { page, second, button, editor, edit, review, get, chat } = await setup(t)
  await edit(page, 'Keep me')
  await edit(second, 'Current')
  await editor(second).press('Control+Enter')
  await second.locator('#chat .prose').filter({ hasText: 'Current' }).waitFor()
  const rejected = page.waitForResponse((r) => r.request().method() === 'PATCH' && r.url().includes('/messages/'))
  await editor(page).press('Control+Enter')
  const response = await rejected
  assert.equal(response.status(), 409)
  assert.equal(response.request().postDataJSON().revision, chat.revision)
  await button(page, '核对草稿').click()
  assert.equal(await review.getByLabel('我的编辑草稿').inputValue(), 'Keep me')
  await button(review, '放弃编辑草稿').click()
  assert.equal((await get()).messages.at(-1).content, 'Current')
  await button(page, '编辑消息').click()
  assert.equal(await editor(page).inputValue(), 'Current')
})

test('Deleting the edited row remotely preserves a copyable draft without locking new messages', async (t) => {
  const { page, button, edit, review, sync, get, path, post } = await setup(t)
  const { cursor } = await get()
  await edit(page, 'Local draft before deletion')
  await post(`${path}/removal`, { mode: 'messages', ids: [cursor.leaf], revision: cursor.revision }, 'DELETE')
  await sync()
  await page.getByLabel('消息草稿').fill('Next line')
  assert.equal(await button(page, '发送').isDisabled(), false)
  await button(page, '核对草稿').click()
  assert.equal(await review.getByLabel('我的编辑草稿').inputValue(), 'Local draft before deletion')
  assert.equal(await button(review, '继续编辑').count(), 0)
  assert.equal(await button(review, '复制正文').isEnabled(), true)
  await button(review, '放弃编辑草稿').click()
  assert.equal(await page.getByLabel('消息草稿').inputValue(), 'Next line')
  assert.ok(!(await get()).messages.some((line) => line.id === cursor.leaf))
})

test('Older pages revalidate an edited row once after a local bookmark observes a concurrent change', async (t) => {
  const { page, base, post } = await fixture(t)
  const actor = await post('/characters', { name: 'Guide' })
  const chat = await post('/worlds/1/chats', {
    roster: { actors: [actor.id], muted: [] },
    options: {},
    history: Array.from({ length: 66 }, (_, index) =>
      JSON.stringify({ name: 'Guide', is_user: false, mes: `Line ${index}` }),
    ).join('\n'),
  })
  const path = `/worlds/1/chats/${chat.id}`
  const button = (name, root = page) => root.getByRole('button', { name, exact: true })
  await page.goto(base)
  await button('加载更早的消息').click()
  const rows = page.locator('article[data-id]')
  await rows.first().getByText('Line 0', { exact: true }).waitFor()
  const older = rows.nth(1)
  const id = Number(await older.getAttribute('data-id'))
  const before = Number(await rows.nth(2).getAttribute('data-id'))
  const lookups = []
  page.on('request', (r) => {
    const url = new URL(r.url())
    if (url.pathname.endsWith('/messages')) lookups.push(Object.fromEntries(url.searchParams))
  })
  const latest = await post(`${path}/messages/${id}`, { revision: chat.revision, text: 'Remote edit' }, 'PATCH')
  await button('消息操作', rows.last()).click()
  await button('收藏消息').click()
  await rows.last().getByLabel('已收藏').waitFor()
  const editor = page.getByRole('textbox', { name: '编辑消息', exact: true })
  for (let i = 0; i < 2; i++) {
    await button('编辑消息', older).click()
    assert.equal(await editor.inputValue(), 'Remote edit')
    await editor.press('Escape')
    await older.locator('.prose').getByText('Remote edit', { exact: true }).waitFor()
  }
  assert.deepEqual(lookups, [{ before: String(before), revision: String(latest.revision), limit: '1' }])
  assert.equal(await rows.count(), 66)
})
