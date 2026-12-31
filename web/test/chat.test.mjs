import assert from 'node:assert/strict'
import { test } from 'node:test'
import { apiFetch, fixture } from './fixture.mjs'

function chunk(res, delta, finish_reason = null) {
  const data = {
    id: 'chatcmpl-web',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'test',
    choices: [{ index: 0, delta, finish_reason }],
  }
  res.write(`data: ${JSON.stringify(data)}\n\n`)
}

async function chat(t) {
  const calls = []
  let stream
  const { page, base, post } = await fixture(t, async (req, res) => {
    if (req.url !== '/v1/chat/completions') return res.writeHead(404).end()
    let body = ''
    for await (const part of req) body += part
    const payload = JSON.parse(body)
    calls.push(payload)
    if (body.includes('fail-input')) {
      res.writeHead(400, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ error: { message: 'Test request rejected.', type: 'invalid_request_error' } }))
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    chunk(res, { role: 'assistant', content: 'streamed' })
    stream = res
  })
  function complete() {
    chunk(stream, { content: ' answer' })
    chunk(stream, {}, 'stop')
    stream.end('data: [DONE]\n\n')
  }
  await post('/app-settings', { model: 'compatible/test' }, 'PATCH')
  const card = await post('/characters', { name: 'Test actor' })
  const cursor = await post('/worlds/1/chats', {
    roster: { actors: [card.id], muted: [] },
    options: {},
    greeting: null,
  })
  const draft = page.locator('textarea.draft')
  const submit = page.locator('button[aria-label="发送"]')
  const partial = page.locator('.stream').filter({ hasText: 'streamed' })
  const saved = page.locator('article[data-id] .prose').filter({ hasText: 'streamed answer' })
  async function send(text) {
    await draft.fill(text)
    await submit.click()
  }
  const transcript = async () => {
    const { chat } = await (await apiFetch(`${base}/api/resume`)).json()
    return chat.messages.map((message) => message.content)
  }
  const append = (content) => chunk(stream, { content })
  return { page, base, post, cursor, calls, draft, submit, partial, saved, send, append, complete, transcript }
}

test('A long stream preserves a selected passage and renders multiline Markdown once committed', async (t) => {
  const { page, base, send, partial, append, complete, transcript } = await chat(t)
  await page.goto(base)
  await send('Read')
  await partial.waitFor()
  const passage = 'first line\n'.repeat(300)
  const first = `\n\n\`\`\`text\n${passage}`
  const second = 'last line\n```\n\n**Final**'
  append(first)
  await page.waitForFunction(
    (expected) => document.querySelector('.stream .prose')?.textContent === expected,
    `streamed${first}`,
  )
  await partial.locator('.prose').evaluate((node) => {
    const selection = window.getSelection()
    selection.setBaseAndExtent(node.firstChild, 0, node.firstChild, 8)
  })
  append(second)
  await page.waitForFunction(() => document.querySelector('.stream .prose')?.textContent.endsWith('**Final**'))
  assert.equal(await page.evaluate(() => window.getSelection().toString()), 'streamed')
  complete()
  const prose = page.locator('article[data-author="assistant"][data-id] .prose').last()
  await prose.locator('strong').waitFor()
  assert.equal(await prose.locator('strong').innerText(), 'Final')
  assert.equal(await prose.locator('pre code').textContent(), `${passage}last line\n`)
  assert.deepEqual(await transcript(), ['Read', `streamed${first}${second} answer`])
})

test('A streamed turn persists once and cancelled or failed requests keep the original input', {
  timeout: 45000,
}, async (t) => {
  const { page, base, calls, draft, submit, partial, saved, send, complete, transcript } = await chat(t)
  await page.goto(base)
  await send('first-input')
  await partial.waitFor()
  assert.deepEqual(await page.locator('article .prose').allTextContents(), ['first-input', 'streamed'])
  assert.equal(await draft.inputValue(), '')
  assert.deepEqual(await transcript(), [])
  complete()
  await saved.waitFor()
  assert.equal(await draft.inputValue(), '')
  await page.reload()
  await saved.waitFor()
  assert.equal(await saved.count(), 1)
  assert.deepEqual(await transcript(), ['first-input', 'streamed answer'])

  await send('stop-input')
  await partial.waitFor()
  await page.locator('button[aria-label="停止"]').click()
  await submit.waitFor()
  assert.equal(await draft.inputValue(), 'stop-input')
  assert.deepEqual(await page.locator('article .prose').allTextContents(), ['first-input', 'streamed answer'])
  const refreshed = page.waitForResponse(`${base}/api/resume`)
  await send('fail-input')
  await refreshed
  await submit.waitFor()
  assert.equal(await draft.inputValue(), 'fail-input')
  assert.equal(await partial.count(), 0)
  assert.deepEqual(await page.locator('article .prose').allTextContents(), ['first-input', 'streamed answer'])
  assert.equal(calls.length, 3)
  assert.deepEqual(await transcript(), ['first-input', 'streamed answer'])
})

test('Sending is immediate, even before POST, and a new draft with identical text survives confirmation', async (t) => {
  const { page, base, send, partial, draft, saved, complete, calls, transcript } = await chat(t)
  const gate = Promise.withResolvers()
  await page.route(
    '**/runs',
    async (route) => {
      await gate.promise
      await route.continue()
    },
    { times: 1 },
  )
  await page.goto(base)
  const rows = page.locator('.timeline article .prose')
  try {
    await send('same text')
    await rows.first().waitFor()
    assert.deepEqual(await rows.allTextContents(), ['same text'])
    assert.equal(await draft.inputValue(), '')
    assert.equal(calls.length, 0)
  } finally {
    gate.resolve()
  }
  await partial.waitFor()
  await draft.fill('same text')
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
    const pending = page.waitForRequest('**/api/resume')
    complete()
    await pending
    assert.equal(await rows.first().textContent(), 'same text')
  } finally {
    sync.resolve()
  }
  await saved.waitFor()
  assert.equal(await draft.inputValue(), 'same text')
  assert.deepEqual(await rows.allTextContents(), ['same text', 'streamed answer'])
  assert.deepEqual(await transcript(), ['same text', 'streamed answer'])
  assert.equal(calls.length, 1)
})

test('Disabling streamed replies still shows the submitted line and cancellation keeps a newer draft', async (t) => {
  const { page, base, send, draft, submit, transcript } = await chat(t)
  await page.goto(base)
  const settings = page.locator('nav').getByRole('button', { name: '用户设置' })
  await settings.click()
  await page.getByText('输入与生成', { exact: true }).waitFor()
  await page.getByLabel('逐段显示回复').uncheck()
  await settings.click()
  const connected = page.waitForResponse('**/events*')
  await send('first draft')
  await connected
  assert.deepEqual(await page.locator('article .prose').allTextContents(), ['first draft'])
  await draft.fill('next draft')
  await page.getByRole('button', { name: '停止', exact: true }).click()
  await submit.waitFor()
  assert.equal(await draft.inputValue(), 'next draft')
  assert.equal(await page.locator('.timeline article').count(), 0)
  assert.deepEqual(await transcript(), [])
})

test('Reloading an active chat restores its SSE snapshot without another model call', { timeout: 30000 }, async (t) => {
  const { page, base, post, cursor, calls, draft, partial, saved, complete, transcript } = await chat(t)
  const path = `/worlds/1/chats/${cursor.id}/runs`
  const run = await post(path, {
    revision: cursor.revision,
    operation: { type: 'ask', text: 'resume-input' },
  })
  const events = `${base}/api${path}/${run.id}/events`
  await Promise.all([page.waitForRequest((req) => req.url().split('?')[0] === events), page.goto(base)])
  await partial.waitFor()
  await Promise.all([page.waitForRequest((req) => req.url().split('?')[0] === events), page.reload()])
  await partial.waitFor()
  await draft.fill('next message')
  complete()
  await saved.waitFor()
  assert.equal(await draft.inputValue(), 'next message')
  assert.equal(calls.length, 1)
  assert.deepEqual(await transcript(), ['resume-input', 'streamed answer'])
})
test('A closed event stream resumes the same job from its snapshot without resubmitting the model request', async (t) => {
  const { page, base, cursor, calls, send, saved, complete, transcript } = await chat(t)
  const root = `${base}/api/worlds/1/chats/${cursor.id}/runs/`
  const events = (url) => url.href.startsWith(root) && url.pathname.endsWith('/events')
  await page.route(events, (route) => route.fulfill({ status: 204 }), { times: 1 })
  await page.goto(base)
  const snapshot = page.waitForResponse(
    (r) => r.url().startsWith(root) && !r.url().includes('/events') && r.request().method() === 'GET',
  )
  await send('resume-on-close')
  const state = await (await snapshot).json()
  assert.equal(state.phase, 'writing')
  const connected = await page.waitForResponse((r) => events(new URL(r.url())) && r.status() === 200)
  assert.equal(connected.url().split('?')[0], `${root}${state.id}/events`)
  complete()
  await saved.waitFor()
  assert.equal(calls.length, 1)
  assert.deepEqual(await transcript(), ['resume-on-close', 'streamed answer'])
})

test('A rejected send restores the original draft without writing or resubmitting it', async (t) => {
  const { page, base, draft, submit, send, calls, transcript } = await chat(t)
  await page.goto(base)
  let posts = 0
  await page.route('**/runs', (route) => {
    posts++
    return route.fulfill({ status: 400, json: { error: 'Input rejected' } })
  })
  const original = '  original text \n'
  await send(original)
  await page.getByText('Input rejected').waitFor()
  await submit.waitFor()
  assert.equal(await draft.inputValue(), original)
  assert.equal(await page.locator('.timeline article').count(), 0)
  assert.deepEqual(await transcript(), [])
  assert.equal(posts, 1)
  assert.equal(calls.length, 0)
})

test('Only unsent drafts survive a tab reload, including edits made during a pending reply', async (t) => {
  const { page, base, draft, partial, complete, saved, send, calls, transcript } = await chat(t)
  await page.goto(base)
  await draft.fill('first note')
  await page.reload()
  await draft.waitFor()
  assert.equal(await draft.inputValue(), 'first note')
  assert.equal(await page.evaluate(() => sessionStorage.getItem('nobot.unsent')), null)
  await send('my question')
  await partial.waitFor()
  await page.reload()
  await partial.waitFor()
  assert.equal(await draft.inputValue(), '')
  await draft.fill('replacement')
  await page.reload()
  await partial.waitFor()
  assert.equal(await draft.inputValue(), 'replacement')
  complete()
  await saved.waitFor()
  assert.equal(await draft.inputValue(), 'replacement')
  assert.equal(calls.length, 1)
  assert.deepEqual(await transcript(), ['my question', 'streamed answer'])
})

test('A saved reply remains visible during a sync failure and only history is requested again', async (t) => {
  const { page, base, draft, partial, saved, send, complete, calls, transcript } = await chat(t)
  await page.goto(base)
  await send('first')
  await partial.waitFor()
  await draft.fill('next thought')
  await page.route('**/api/resume', (route) => route.fulfill({ status: 503, json: { error: 'Unavailable' } }), {
    times: 1,
  })
  complete()
  await page.getByText(/回复已保存，暂时无法同步/).waitFor()
  assert.equal(await draft.inputValue(), 'next thought')
  assert.deepEqual(await page.locator('article .prose').allTextContents(), ['first', 'streamed answer'])
  assert.equal(await page.getByRole('button', { name: '重试生成' }).count(), 0)
  await page.getByRole('button', { name: '重新同步' }).click()
  await saved.waitFor()
  assert.equal(await draft.inputValue(), 'next thought')
  assert.equal(calls.length, 1)
  assert.deepEqual(await transcript(), ['first', 'streamed answer'])
})
