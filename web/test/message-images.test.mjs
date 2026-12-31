import assert from 'node:assert/strict'
import { test } from 'node:test'
import { apiFetch, fixture } from './fixture.mjs'

async function open(t, completions) {
  const { page, base, post } = await fixture(t, completions)
  await post('/app-settings', { model: 'compatible/vision' }, 'PATCH')
  const actor = await post('/characters', { name: 'Reader' })
  const create = (title) => post('/worlds/1/chats', { roster: { actors: [actor.id], muted: [] }, options: { title } })
  await create('Other chat')
  const chat = await create('Photo chat')
  const read = async () => (await apiFetch(`${base}/api/worlds/1/chats/${chat.id}`)).json()
  await page.goto(base)
  const draft = page.locator('.draft')
  await draft.waitFor()
  const button = (name) => page.getByRole('button', { name, exact: true })
  const tray = page.locator('.image-tray')
  const pick = (input) => page.locator('input[aria-label="选择图片"]').setInputFiles(input)
  return { page, draft, button, tray, pick, read }
}

async function png(page, width = 48) {
  const data = await page.evaluate((w) => {
    const canvas = document.createElement('canvas')
    canvas.width = w
    canvas.height = w / 2
    const ctx = canvas.getContext('2d')
    ctx.fillStyle = 'seagreen'
    ctx.fillRect(0, 0, w, w / 2)
    return canvas.toDataURL()
  }, width)
  return { name: 'image.png', mimeType: 'image/png', buffer: Buffer.from(data.split(',')[1], 'base64') }
}

test('A settings sheet reserves the live height of an illustrated draft and does not intercept its buttons', async (t) => {
  const { page, draft, pick, tray, button } = await open(t)
  const input = 'A longer draft\n'.repeat(5)
  await page.setViewportSize({ width: 1280, height: 720 })
  await draft.fill(input)
  await pick(await png(page))
  await tray.locator('img').waitFor()
  await page.locator('nav').getByRole('button', { name: '用户设置' }).click()
  await page.locator('#prefs .prefs-grid').waitFor()
  const composer = page.locator('.composer')
  for (const width of [1280, 1000, 760]) {
    await page.setViewportSize({ width, height: 720 })
    const bar = await composer.boundingBox()
    const panel = await page.locator('#prefs').boundingBox()
    assert.ok(panel.y + panel.height <= bar.y)
    await button('发送').click({ trial: true })
    assert.equal(await draft.inputValue(), input)
  }
  await button('会话菜单').click()
  await page.locator('#prefs').waitFor({ state: 'detached' })
  const menu = await button('搜索与收藏').boundingBox()
  const header = await page.locator('.work-bar').boundingBox()
  assert.ok(menu.y >= header.y + header.height)
  assert.equal(await tray.locator('img').count(), 1)
})

test('An image-only draft is resized, previewed and shown immediately, then replayed when swiping', async (t) => {
  const ready = Promise.withResolvers()
  const calls = []
  let url
  const { page, button, tray, pick, read } = await open(t, async (req, res) => {
    let body = ''
    for await (const part of req) body += part
    calls.push(JSON.parse(body))
    await ready.promise
    const content = calls.length === 1 ? `Seen ![local](${url}) ![remote](https://example.invalid/image.png)` : 'Again'
    const chunk = {
      id: 'vision',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'vision',
      choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: 'stop' }],
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`)
  })
  t.after(() => ready.resolve())
  const original = await png(page, 2400)
  await pick(original)
  const photo = tray.locator('img')
  await page.waitForFunction(() => document.querySelector('.image-tray img')?.naturalWidth > 0)
  url = await photo.getAttribute('src')
  assert.match(url, /^\/api\/images\/[0-9a-f]{64}$/)
  assert.deepEqual(await photo.evaluate((el) => [el.naturalWidth, el.naturalHeight]), [1600, 800])
  await button('写作工具').click()
  await button('预览提示词').click()
  const preview = page.getByRole('dialog', { name: '预览提示词' })
  assert.equal(await preview.locator('.chat-images img').getAttribute('src'), url)
  await button('关闭').click()
  assert.equal(calls.length, 0)
  const submitted = page.waitForRequest('**/runs')
  await button('发送').click()
  assert.deepEqual((await submitted).postDataJSON().operation, { type: 'ask', text: '', images: [url] })
  assert.equal(
    await page.locator('article[data-author="user"]:not([data-id]) .chat-images img').getAttribute('src'),
    url,
  )
  assert.equal(await tray.count(), 0)
  ready.resolve()
  const reply = page.locator('article[data-author="assistant"][data-id]')
  await reply.getByText(/Seen/).waitFor()
  assert.equal(await reply.locator('.chat-images img').getAttribute('src'), url)
  assert.equal(await reply.locator('img[src^=http]').count(), 0)
  await reply.locator('iframe[title="remote"]').waitFor()
  const saved = await read()
  assert.deepEqual(saved.messages[0].images, [url])
  assert.doesNotMatch(JSON.stringify(saved), /data:image/)
  await page.reload()
  const user = page.locator('article[data-author="user"][data-id]')
  assert.equal(await user.locator('.chat-images img').getAttribute('src'), url)
  await button('生成新备选').click()
  await reply.getByText('Again', { exact: true }).waitFor()
  assert.equal(calls.length, 2)
  for (const call of calls) {
    const images = call.messages.flatMap((m) => m.content).filter((part) => part.type === 'image_url')
    assert.equal(images.length, 1)
    assert.match(images[0].image_url.url, /^data:image\/png;base64,/)
  }
  await button('上一版').click()
  await reply.getByText(/Seen/).waitFor()
  assert.equal(await user.count(), 1)
  assert.equal(await user.locator('.chat-images img').getAttribute('src'), url)
})

test('Image drafts support paste, drop, retry and chat-local removal without losing text', async (t) => {
  const { page, button, draft, tray, pick } = await open(t)
  await page.setViewportSize({ width: 360, height: 720 })
  const first = await png(page)
  const second = await png(page, 72)
  const add = async (type, file) =>
    draft.evaluate(
      (el, { type, data }) => {
        const transfer = new DataTransfer()
        transfer.items.add(
          new File([Uint8Array.from(atob(data), (c) => c.charCodeAt(0))], 'test.png', { type: 'image/png' }),
        )
        const event = { bubbles: true, cancelable: true }
        el.dispatchEvent(
          type === 'paste'
            ? new ClipboardEvent(type, { ...event, clipboardData: transfer })
            : new DragEvent(type, { ...event, dataTransfer: transfer }),
        )
      },
      { type, data: file.buffer.toString('base64') },
    )
  await draft.fill('Keep me')
  await page.route(
    '**/api/images?purpose=draft&chat=*',
    (r) => r.fulfill({ status: 503, json: { error: 'offline' } }),
    {
      times: 1,
    },
  )
  await add('paste', first)
  await button('重试上传').waitFor()
  assert.ok(await button('发送').isDisabled())
  await button('重试上传').click()
  await button('移除图片 1').waitFor()
  await add('drop', second)
  await button('移除图片 2').waitFor()
  const src = () => tray.locator('img').evaluateAll((els) => els.map((el) => el.getAttribute('src')))
  const pair = await src()
  assert.equal(new Set(pair).size, 2)
  await button('查看图片 1').click()
  const modal = page.getByRole('dialog', { name: '图片预览' })
  await button('下一张图片').click()
  assert.equal(await modal.locator('img').getAttribute('src'), pair[1])
  await page.keyboard.press('Escape')
  await modal.waitFor({ state: 'detached' })
  await button('移除图片 1').click()
  assert.deepEqual(await src(), [pair[1]])
  await pick([first, first, first, first])
  await page.getByText('每条消息最多添加 4 张图片。').waitFor()
  assert.deepEqual(await src(), [pair[1]])
  const switchTo = async (title) => {
    await button('会话菜单').click()
    await button('历史会话').click()
    await page.locator('.panel .list-item').filter({ hasText: title }).click()
    await page
      .locator('.timeline')
      .filter({ visible: true })
      .and(page.getByLabel(title, { exact: true }))
      .waitFor()
  }
  await switchTo('Other chat')
  assert.equal(await draft.inputValue(), '')
  assert.deepEqual(await src(), [])
  await switchTo('Photo chat')
  assert.equal(await draft.inputValue(), 'Keep me')
  assert.deepEqual(await src(), [pair[1]])
  await button('移除图片 1').click()
  assert.equal(await tray.count(), 0)
  assert.ok(await page.locator('.composer').evaluate((el) => el.scrollWidth <= el.clientWidth))
})

test('Rejected sends keep both draft parts. Manual player messages persist images without a model', async (t) => {
  const { page, draft, button, pick, read } = await open(t)
  await pick(await png(page))
  await button('移除图片 1').waitFor()
  const src = await page.locator('.image-tray img').getAttribute('src')
  await draft.fill('with photo')
  await page.route('**/runs', (r) => r.fulfill({ status: 400, json: { error: 'Vision not available' } }), { times: 1 })
  await button('发送').click()
  await page.getByText('Vision not available').waitFor()
  await button('移除图片 1').waitFor()
  assert.equal(await draft.inputValue(), 'with photo')
  assert.equal((await read()).messages.length, 0)
  await button('写作工具').click()
  await button('只写入我的台词').click()
  await page.locator('button[type="submit"][aria-label="只写入我的台词"]').click()
  const saved = page.locator('article[data-id]')
  await saved.getByText('with photo').waitFor()
  assert.equal(await saved.locator('.chat-images img').getAttribute('src'), src)
  await button('编辑消息').click()
  const editor = page.getByRole('textbox', { name: '编辑消息', exact: true })
  await editor.fill('')
  await editor.press('Control+Enter')
  await editor.waitFor({ state: 'detached' })
  const { messages } = await read()
  assert.equal(messages[0].content, '')
  assert.deepEqual(messages[0].images, [src])
  await button('消息操作').click()
  await button('收藏消息').click()
  await saved.locator('.starred').waitFor()
  await button('会话菜单').click()
  await button('搜索与收藏').click()
  await page.getByLabel('只看收藏').check()
  await page.locator('.search-hit').getByText('[图片 × 1]', { exact: true }).click()
  await page.locator('dialog').waitFor({ state: 'detached' })
})

test('Removing duplicate images after a reload targets the original upload and retries a failed release', async (t) => {
  const { page, button, pick } = await open(t)
  const image = await png(page)
  const upload = async (i) => {
    const received = page.waitForResponse('**/api/images?purpose=draft&chat=*')
    await pick(image)
    const { ticket } = await (await received).json()
    await button(`移除图片 ${i}`).waitFor()
    return ticket
  }
  const first = await upload(1)
  const second = await upload(2)
  assert.notEqual(first, second)
  await page.reload()
  await button('移除图片 2').waitFor()
  const release = (ticket) => page.waitForResponse(`**/api/images/drafts/${ticket}`)
  await page.route(
    `**/api/images/drafts/${first}`,
    (route) => route.fulfill({ status: 503, json: { error: 'offline' } }),
    { times: 1 },
  )
  const failed = release(first)
  await button('移除图片 1').click()
  assert.equal((await failed).status(), 503)
  await button('移除图片 2').waitFor({ state: 'hidden' })
  const retried = release(first)
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  assert.equal((await retried).status(), 200)
  const last = release(second)
  await button('移除图片 1').click()
  assert.equal((await last).status(), 200)
})
