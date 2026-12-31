import assert from 'node:assert/strict'
import { test } from 'node:test'
import { apiFetch, fixture } from './fixture.mjs'

function send(stream, content, done = false) {
  const chunk = {
    id: 'inline',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'test',
    choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: done ? 'stop' : null }],
  }
  if (!stream.headersSent) stream.writeHead(200, { 'content-type': 'text/event-stream' })
  stream.write(`data: ${JSON.stringify(chunk)}\n\n`)
  if (done) stream.end('data: [DONE]\n\n')
}

async function setup(t) {
  const response = Promise.withResolvers()
  let calls = 0
  const { page, post, base } = await fixture(t, (req, res) => {
    req.resume()
    calls++
    response.resolve(res)
  })
  await post('/app-settings', { model: 'compatible/test' }, 'PATCH')
  const upload = await apiFetch(`${base}/api/images`, {
    method: 'POST',
    headers: { 'X-NoBot': '1', 'content-type': 'image/png' },
    body: Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    ),
  })
  assert.ok(upload.ok)
  const { url } = await upload.json()
  const actor = await post('/characters', { name: 'Mia', avatar: url })
  const chat = await post('/worlds/1/chats', {
    roster: { actors: [actor.id], muted: [] },
    options: {},
    history: [
      { name: 'User', is_user: true, mes: 'Question' },
      { name: 'Mia', is_user: false, mes: 'Old reply' },
    ]
      .map((m) => JSON.stringify(m))
      .join('\n'),
  })
  await page.goto(base)
  const rows = page.locator('#chat article')
  const previous = page.locator(`article[data-id="${chat.leaf}"]`)
  await previous.getByText('Old reply', { exact: true }).waitFor()
  const button = (name) => page.getByRole('button', { name, exact: true })
  const draft = page.locator('textarea.draft')
  async function inline(text) {
    await previous.locator('.prose').getByText(text, { exact: true }).waitFor()
    assert.deepEqual(await rows.locator('.prose').allTextContents(), ['Question', text])
    assert.equal(await previous.locator('.byline strong').textContent(), 'Mia')
    assert.equal(new URL(await previous.locator('.avatar img').getAttribute('src'), base).pathname, `${url}/avatar`)
  }
  return { page, post, chat, rows, button, previous, draft, inline, response: response.promise, calls: () => calls }
}

test('A retry replaces its original row before the POST returns and retains the previous branch on success', async (t) => {
  const { page, rows, button, previous, draft, inline, response, calls } = await setup(t)
  await draft.fill('Unsent')
  const avatar = await previous.locator('.avatar').elementHandle()
  const gate = Promise.withResolvers()
  await page.route(
    '**/runs',
    async (route) => {
      await gate.promise
      await route.continue()
    },
    { times: 1 },
  )
  await button('会话菜单').click()
  try {
    await button('重新生成').click()
    await inline('正在生成…')
    assert.equal(calls(), 0)
  } finally {
    gate.resolve()
  }
  const stream = await response
  await inline('正在生成…')
  send(stream, 'New')
  await inline('New')
  assert.equal(await avatar.evaluate((el) => el.isConnected), true)
  send(stream, ' reply', true)
  await button('上一版').waitFor()
  assert.deepEqual(await rows.locator('.prose').allTextContents(), ['Question', 'New reply'])
  await button('上一版').click()
  await inline('Old reply')
  assert.equal(await draft.inputValue(), 'Unsent')
  assert.equal(calls(), 1)
})

test('A new swipe resumes in the same row after reload and restores its original text on stop', async (t) => {
  const { page, button, inline, response, calls } = await setup(t)
  await button('生成新备选').click()
  const stream = await response
  send(stream, 'Partial')
  await inline('Partial')
  await page.reload()
  await inline('Partial')
  await button('停止').click()
  await inline('Old reply')
  await button('生成新备选').waitFor()
  assert.equal(calls(), 1)
})

test('A failed retry restores the original reply without waiting for a history refresh', async (t) => {
  const { page, button, inline, response, draft, calls } = await setup(t)
  await draft.fill('Unsent')
  await button('生成新备选').click()
  const stream = await response
  await inline('正在生成…')
  const sync = Promise.withResolvers()
  await page.route(
    '**/api/resume',
    async (route) => {
      await sync.promise
      await route.continue()
    },
    { times: 1 },
  )
  try {
    const refreshing = page.waitForRequest('**/api/resume')
    stream.writeHead(400, { 'content-type': 'application/json' })
    stream.end(JSON.stringify({ error: { message: 'Request rejected.', type: 'invalid_request_error' } }))
    await refreshing
    await inline('Old reply')
  } finally {
    sync.resolve()
  }
  assert.equal(await draft.inputValue(), 'Unsent')
  assert.equal(calls(), 1)
})

test('A hidden retry draft stays local to its chat as selection changes', async (t) => {
  const { page, post, chat, rows, button, inline, response, calls } = await setup(t)
  const settings = page.locator('nav').getByRole('button', { name: '用户设置' })
  await settings.click()
  await page.getByLabel('逐段显示回复').uncheck()
  await settings.click()
  await button('生成新备选').click()
  const stream = await response
  send(stream, 'Partial')
  await inline('正在生成…')
  await post('/worlds/1/chats', {
    roster: { actors: [], muted: [] },
    options: {},
    history: JSON.stringify({ is_user: true, name: 'User', mes: 'Other chat' }),
  })
  await page.reload()
  await page.getByText('Other chat', { exact: true }).first().waitFor()
  assert.deepEqual(await rows.locator('.prose').allTextContents(), ['Other chat'])
  await post('/worlds/1/select', { chat: chat.id })
  await Promise.all([page.waitForRequest('**/events*'), page.reload()])
  await inline('正在生成…')
  send(stream, ' final', true)
  await button('上一版').waitFor()
  assert.deepEqual(await rows.locator('.prose').allTextContents(), ['Question', 'Partial final'])
  assert.equal(calls(), 1)
})

test('Continue appends to the same reply once, preserves the draft and survives reload', async (t) => {
  const { button, inline, draft, response, calls, page } = await setup(t)
  await draft.fill('Unsent')
  await button('写作工具').click()
  const started = page.waitForRequest((r) => r.method() === 'POST' && r.url().endsWith('/runs'))
  await button('续写最后一条回复').click()
  assert.equal((await started).postDataJSON().operation.type, 'continue')
  const stream = await response
  send(stream, ' grows')
  send(stream, ' longer.', true)
  await inline('Old reply grows longer.')
  assert.equal(await draft.inputValue(), 'Unsent')
  await page.reload()
  await inline('Old reply grows longer.')
  assert.equal(calls(), 1)
})
