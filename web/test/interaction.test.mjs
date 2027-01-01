import assert from 'node:assert/strict'
import { test } from 'node:test'
import { apiFetch, fixture } from './fixture.mjs'

async function openChat(t, lines, completions) {
  const { page, base, post } = await fixture(t, completions)
  const card = await post('/characters', { name: 'A' })
  const chat = await post('/worlds/1/chats', {
    roster: { actors: [card.id], muted: [] },
    options: {},
    history: lines.map((entry) => JSON.stringify({ name: 'A', is_user: false, ...entry })).join('\n'),
  })
  const requests = []
  page.on('request', (req) => requests.push(new URL(req.url()).pathname))
  const button = (name) => page.getByRole('button', { name, exact: true })
  const draft = page.locator('.draft')
  const path = `/worlds/1/chats/${chat.id}`
  return { page, base, post, path, requests, button, draft }
}

test('Reply keys browse existing variants without charging and respect typing, selection, editing and IME', async (t) => {
  const { page, base, requests, button, draft } = await openChat(t, [
    { mes: 'First', swipes: ['First', 'Second'], swipe_id: 0 },
  ])
  await page.goto(base)
  await button('下一版').waitFor()
  await draft.fill('Unsent')
  await draft.press('ArrowRight')
  await draft.fill('')
  await draft.dispatchEvent('keydown', { key: 'ArrowRight', isComposing: true })
  await draft.dispatchEvent('keydown', { key: 'ArrowUp', isComposing: true })
  await page.locator('.prose p').selectText()
  await page.keyboard.press('ArrowRight')
  assert.equal(await page.locator('.editing').count(), 0)
  await draft.click()
  await draft.press('ArrowLeft')
  await draft.press('ArrowRight')
  await page.getByText('Second', { exact: true }).waitFor()
  await button('上一版').waitFor()
  assert.equal(await button('生成新备选').count(), 0)
  await draft.press('ArrowRight')
  await draft.press('ArrowUp')
  const editor = page.getByRole('textbox', { name: '编辑消息', exact: true })
  await editor.fill('Discard me')
  await editor.press('Escape')
  await page.getByText('Second', { exact: true }).waitFor()
  await draft.press('ArrowUp')
  await editor.fill('Final')
  await editor.press('Control+Enter')
  await page.locator('.prose').getByText('Final').waitFor()
  assert.equal(requests.filter((path) => path.endsWith('/branches')).length, 1)
  assert.equal(requests.filter((path) => path.endsWith('/runs')).length, 0)
})

test('Only an explicit click on the last reply generates a new variant and preserves the draft', async (t) => {
  let calls = 0
  const { page, base, post, draft, button, requests } = await openChat(
    t,
    [
      { name: 'User', is_user: true, mes: 'Question' },
      { mes: 'First', swipes: ['First', 'Second'], swipe_id: 0 },
    ],
    (_req, res) => {
      calls++
      const chunk = {
        id: 'test',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'test',
        choices: [{ index: 0, delta: { role: 'assistant', content: 'Third' }, finish_reason: 'stop' }],
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`)
    },
  )
  await post('/app-settings', { model: 'compatible/test' }, 'PATCH')
  await page.goto(base)
  await button('下一版').click()
  const generate = button('生成新备选')
  await generate.waitFor()
  const advance = button('下一版')
  assert.ok(await advance.isDisabled())
  const end = await advance.boundingBox()
  const action = await generate.boundingBox()
  assert.ok(action.y >= end.y + end.height || action.x >= end.x + end.width)
  assert.match(await generate.getAttribute('title'), /费用/)
  const id = Number(await page.locator('article').last().getAttribute('data-id'))
  await draft.press('ArrowRight')
  await draft.fill('Unsent')
  assert.equal(requests.filter((path) => path.endsWith('/runs')).length, 0)
  const run = page.waitForRequest('**/runs')
  await generate.click()
  assert.deepEqual((await run).postDataJSON().operation, { type: 'retry', mode: 'swipe', id })
  await page.locator('article[data-id] .prose').getByText('Third').waitFor()
  await button('上一版').click()
  await page.getByText('Second', { exact: true }).waitFor()
  assert.equal(await draft.inputValue(), 'Unsent')
  assert.equal(requests.filter((path) => path.endsWith('/runs')).length, 1)
  assert.equal(calls, 1)
})

test('Search is explicit, opens local bookmarks and reads a distant result with at most one history page', async (t) => {
  const { page, base, requests, button } = await openChat(
    t,
    Array.from({ length: 132 }, (_, i) => ({ mes: `Entry ${i} text` })),
  )
  await page.goto(base)
  await button('消息操作').last().click()
  await button('收藏消息').click()
  await page.locator('article .starred').waitFor()
  async function find() {
    await button('会话菜单').click()
    await button('搜索与收藏').click()
  }
  await find()
  const search = page.getByRole('searchbox', { name: '搜索当前会话' })
  await search.fill('Entry 2 text')
  assert.equal(requests.filter((path) => path.endsWith('/search')).length, 0)
  await search.press('Enter')
  await page.locator('.search-hit').filter({ hasText: 'Entry 2 text' }).click()
  await page.getByText('展开前文', { exact: false }).click()
  await page.locator('dialog').getByText('Entry 1 text', { exact: true }).waitFor()
  await button('返回搜索结果').click()
  await search.fill('')
  await page.getByLabel('只看收藏').check()
  await page.locator('.search-hit').getByText('Entry 131 text', { exact: true }).click()
  await page.locator('dialog').waitFor({ state: 'detached' })
  assert.equal(requests.filter((path) => path.endsWith('/messages')).length, 1)
  assert.equal(requests.filter((path) => path.endsWith('/search')).length, 2)
  assert.equal(requests.filter((path) => path.endsWith('/branches') || path.endsWith('/runs')).length, 0)
})

test('Prompt inspection is opt-in, text only and excludes hidden notes and unsubmitted writing modes', async (t) => {
  const { page, base, path, post, draft, button, requests } = await openChat(t, [{ mes: 'Hello' }])
  const get = async (url) => (await apiFetch(`${base}/api${url}`)).json()
  const { preset } = await get('/prompt-presets/tavern')
  const { id } = await post('/prompt-presets', { ...preset, name: 'Inspect', generation: { topA: 0.5 } })
  const { cursor } = await get(path)
  const next = await post(path, { revision: cursor.revision, options: { promptPreset: id } }, 'PATCH')
  await post(`${path}/messages`, { revision: next.revision, line: { kind: 'comment', text: 'private note' } })
  await page.goto(base)
  const text = '<b>draft text only</b>'
  await draft.fill(text)
  await button('写作工具').click()
  assert.equal(requests.filter((path) => path.endsWith('/prompt-preview')).length, 0)
  await button('预览提示词').click()
  const preview = page.getByRole('dialog', { name: '预览提示词' })
  await preview.getByText('预计输入').waitFor()
  assert.match(await preview.innerText(), /topA/)
  assert.match(await preview.innerText(), /<b>draft text only<\/b>/)
  assert.doesNotMatch(await preview.innerText(), /private note/)
  assert.equal(await preview.locator('b').count(), 0)
  await button('关闭').click()
  await button('写作工具').click()
  await button('私密批注').click()
  await button('写作工具').click()
  assert.ok(await button('预览提示词').isDisabled())
  assert.equal(await draft.inputValue(), text)
  assert.equal(requests.filter((path) => path.endsWith('/prompt-preview')).length, 1)
  assert.equal(requests.filter((path) => path.endsWith('/runs')).length, 0)
})

test('Escape stops an in-flight reply without clearing the player draft', async (t) => {
  const { page, base, post } = await fixture(t, (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.flushHeaders()
  })
  await post('/app-settings', { model: 'compatible/test' }, 'PATCH')
  await post('/worlds/1/chats', { roster: { actors: [], muted: [] }, options: {} })
  await page.goto(base)
  await page.locator('.draft').fill('Keep this text')
  await page.getByRole('button', { name: '发送', exact: true }).click()
  await page.getByRole('button', { name: '停止', exact: true }).waitFor()
  await page.getByRole('button', { name: '写作工具' }).click()
  await page.keyboard.press('Escape')
  assert.equal(await page.locator('.composer').getByRole('list').count(), 0)
  assert.ok(await page.locator('.composer').getByRole('button', { name: '停止', exact: true }).isEnabled())
  const cancelled = page.waitForResponse((res) => res.request().method() === 'DELETE' && res.url().includes('/runs/'))
  await page.keyboard.press('Escape')
  assert.ok((await cancelled).ok())
  await page.getByRole('button', { name: '发送', exact: true }).waitFor()
  assert.equal(await page.locator('.draft').inputValue(), 'Keep this text')
  assert.equal(await page.locator('article[data-id]').count(), 0)
})

test('Composer lists expand above the draft and close on toggle, outside click, action or Escape', async (t) => {
  const { page, base, button, draft } = await openChat(t, [{ mes: 'Hello' }])
  await page.setViewportSize({ width: 360, height: 670 })
  await page.goto(base)
  const menu = button('会话菜单')
  const tools = button('写作工具')
  const list = page.locator('.composer').getByRole('list')
  await draft.fill('Unsent')
  await menu.click()
  await list.getByText('搜索与收藏').waitFor()
  assert.equal(await page.locator('dialog').count(), 0)
  assert.equal(await menu.getAttribute('aria-expanded'), 'true')
  await tools.click()
  await list.getByText('旁白').waitFor()
  assert.equal(await list.count(), 1)
  assert.equal(await menu.getAttribute('aria-expanded'), 'false')
  assert.equal(await page.locator('dialog').count(), 0)
  const box = await list.boundingBox()
  assert.ok(box.y >= 0 && box.y + box.height <= (await draft.boundingBox()).y)
  await tools.click()
  assert.equal(await list.count(), 0)
  await menu.click()
  await draft.click()
  assert.equal(await list.count(), 0)
  await button('沉浸阅读').click()
  await menu.press('Enter')
  await page.keyboard.press('ArrowDown')
  assert.ok(await button('搜索与收藏').evaluate((node) => document.activeElement === node))
  await page.keyboard.press('Escape')
  assert.ok(await menu.evaluate((node) => document.activeElement === node))
  assert.equal(await list.count(), 0)
  assert.ok(await button('恢复工具栏').isVisible())
  await tools.click()
  await list.getByText('旁白').click()
  assert.equal(await list.count(), 0)
  assert.equal(await draft.inputValue(), 'Unsent')
  assert.ok(await draft.evaluate((node) => document.activeElement === node))
})
