import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fixture } from './fixture.mjs'

test('A 600-message chat keeps a measured, searchable window and anchors the visible passage when paging', async (t) => {
  const { page, base, post } = await fixture(t)
  const actor = await post('/characters', { name: 'Reader' })
  const history = Array.from({ length: 600 }, (_, i) =>
    JSON.stringify({
      name: i % 2 ? 'Reader' : 'You',
      is_user: i % 2 === 0,
      mes: `Message ${i + 1}.\n\n${'A line of dialogue with a *long* pause. '.repeat((i % 9) + 1)}`,
    }),
  ).join('\n')
  await post('/worlds/1/chats', { roster: { actors: [actor.id], muted: [] }, options: {}, history })
  const requests = []
  page.on('request', (request) => requests.push(new URL(request.url()).pathname))
  const button = (name) => page.getByRole('button', { name, exact: true })
  const section = page.locator('#chat')
  const rendered = section.locator('article[data-id]')
  await page.goto(base)
  await section.locator('article[data-id="600"]').waitFor()
  const draft = page.locator('.draft')
  await draft.fill('My thought')
  for (let loaded = 60; loaded < 600; loaded += 60) {
    const previous = button('加载更早的消息')
    await previous.scrollIntoViewIfNeeded()
    const anchor = section.locator(`article[data-id="${601 - loaded}"]`)
    await anchor.waitFor()
    const top = async () => (await anchor.boundingBox()).y
    const y = await top()
    await previous.click()
    await page.locator(`#chat[data-loaded="${loaded + 60}"]`).waitFor()
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    assert.ok(Math.abs(y - (await top())) < 2, `Page at ${loaded} moved the current paragraph`)
  }
  await page.waitForFunction(() => document.querySelectorAll('#chat article[data-id]').length < 110)
  assert.equal(requests.filter((path) => path.endsWith('/messages')).length, 9)
  const initialCount = requests.length
  await draft.pressSequentially(' remains')
  assert.equal(requests.length, initialCount)
  assert.equal(await section.locator('article[data-id="309"]').count(), 0)
  await button('会话菜单').click()
  await button('搜索与收藏').click()
  const search = page.getByRole('searchbox', { name: '搜索当前会话' })
  await search.fill('Message 309.')
  await search.press('Enter')
  await page.locator('.search-hit').filter({ hasText: 'Message 309.' }).click()
  const hit = section.locator('article[data-id="309"]')
  await hit.waitFor()
  await page.waitForFunction(() => {
    const row = document.querySelector('article[data-id="309"]')?.getBoundingClientRect()
    const view = document.querySelector('#chat').getBoundingClientRect()
    return row && row.top >= view.top - 1 && row.bottom <= view.bottom + 1
  })
  assert.equal(requests.filter((path) => path.endsWith('/messages')).length, 9)
  await hit.getByRole('button', { name: '编辑消息', exact: true }).click()
  const editor = hit.locator('textarea')
  await editor.fill('Uncommitted edit')
  await section.evaluate((n) => {
    n.scrollTop = 0
  })
  await section.locator('article[data-id="1"]').waitFor()
  assert.equal(await editor.inputValue(), 'Uncommitted edit')
  await page.setViewportSize({ width: 390, height: 720 })
  await button('回到最新').click()
  await page.waitForFunction(() => {
    const n = document.querySelector('#chat')
    return Math.abs(n.scrollHeight - n.scrollTop - n.clientHeight) < 2
  })
  assert.equal(await draft.inputValue(), 'My thought remains')
  assert.ok((await rendered.count()) < 120)
  assert.ok(await section.evaluate((n) => n.scrollWidth <= n.clientWidth))
})
