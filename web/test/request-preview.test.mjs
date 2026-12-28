import assert from 'node:assert/strict'
import { test } from 'node:test'
import { apiFetch, fixture } from './fixture.mjs'

async function setup(t, { tools = false, messageMode } = {}) {
  const calls = []
  const { page, base, post } = await fixture(t, async (request, response) => {
    let body = ''
    for await (const part of request) body += part
    calls.push(JSON.parse(body))
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    const chunk = {
      id: 'request-preview',
      object: 'chat.completion.chunk',
      model: 'demo',
      created: 1,
      choices: [{ index: 0, delta: { role: 'assistant', content: 'Delivered' }, finish_reason: 'stop' }],
    }
    response.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`)
  })
  await post('/app-settings', { model: 'compatible/demo' }, 'PATCH')
  const actor = await post('/characters', { name: 'Mira', greeting: 'Welcome' })
  const { id, revision, preset } = await post('/prompt-presets/import', {
    source: {
      main_prompt: 'Act as {{char}}',
      jailbreak_prompt: 'A brief reply.',
      top_k: 0,
      min_p: 1,
      top_a: 0.25,
      repetition_penalty: 1.2,
      temperature: 0,
      seed: 0,
      stop: ['<done>'],
    },
  })
  if (messageMode)
    await post(`/prompt-presets/${id}`, { revision, preset: { ...preset, messageMode, names: 'completion' } }, 'PUT')
  const chat = await post('/worlds/1/chats', {
    roster: { actors: [actor.id], muted: [] },
    options: { promptPreset: id },
  })
  const path = `/worlds/1/chats/${chat.id}`
  const { cursor } = await post(`${path}/messages`, {
    revision: chat.revision,
    line: { kind: 'comment', text: 'hidden note' },
  })
  if (tools)
    await post(`${path}/variables`, { revision: cursor.revision, change: { macros: false, tools: true } }, 'PUT')
  let previews = 0
  page.on('request', (req) => {
    if (req.url().endsWith('/prompt-preview')) previews++
  })
  const button = (name) => page.getByRole('button', { name, exact: true })
  async function inspect() {
    const before = previews
    await button('写作工具').click()
    await button('预览提示词').click()
    const sheet = page.getByRole('dialog', { name: '预览提示词' })
    const open = sheet.getByText('请求 JSON', { exact: true })
    await open.click()
    const text = await sheet.locator('pre').textContent()
    assert.doesNotMatch(text, /hidden note|local-web-test|api_key|authorization|data:image\//i)
    await open.click()
    await sheet.locator('pre').waitFor({ state: 'detached' })
    await button('关闭').click()
    assert.equal(previews, before + 1)
    return JSON.parse(text)
  }
  await page.goto(base)
  const draft = page.locator('textarea.draft')
  await draft.fill('visible body')
  return { base, page, calls, button, inspect }
}

test('The first request JSON shares the preview, preserves sampler values and matches outbound messages', async (t) => {
  const { page, calls, button, inspect } = await setup(t)
  const expected = await inspect()
  assert.equal(calls.length, 0)
  assert.equal(expected.temperature, 0)
  assert.equal(expected.seed, 0)
  assert.deepEqual(expected.stop, ['<done>'])
  assert.equal(expected.messages.at(-1).role, 'system')
  for (const key of ['top_k', 'top_a', 'min_p', 'repetition_penalty']) assert.ok(!(key in expected))
  await button('发送').click()
  await page.locator('article[data-id] .prose').getByText('Delivered').waitFor()
  assert.equal(calls.length, 1)
  assert.deepEqual(expected, calls[0])
})

test('The compatible preset exposes explicit extended sampling, names and system formatting', async (t) => {
  const { page, calls, button, inspect } = await setup(t)
  await page.setViewportSize({ width: 360, height: 720 })
  const panel = page.locator('#gen')
  const settings = () => page.locator('nav').getByRole('button', { name: '生成设置' }).click()
  const choice = (name) => panel.getByRole('combobox', { name, exact: true })
  const expand = (name) => panel.getByText(name, { exact: true }).click()
  await settings()
  await expand('高级采样')
  assert.equal(await choice('采样模式').inputValue(), 'auto')
  await choice('采样模式').selectOption('extended')
  await expand('角色与群聊')
  await choice('历史署名').selectOption('completion')
  await expand('格式与模板')
  await choice('系统消息格式').selectOption('preserve')
  await panel.getByRole('checkbox', { name: /合并相邻/ }).check()
  await panel.getByRole('button', { name: '保存预设', exact: true }).click()
  await page.getByText('预设已更新').waitFor()
  await settings()
  const expected = await inspect()
  assert.equal(expected.top_k, 0)
  assert.equal(expected.min_p, 1)
  assert.equal(expected.top_a, 0.25)
  assert.equal(expected.repetition_penalty, 1.2)
  assert.equal(expected.messages.find((m) => m.role === 'assistant').name, 'Mira')
  await button('发送').click()
  await page.locator('article[data-id] .prose').getByText('Delivered').waitFor()
  assert.deepEqual(expected, calls[0])
})

async function attachImage(page) {
  await page.locator('input[aria-label="选择图片"]').setInputFiles({
    name: 'test.png',
    mimeType: 'image/png',
    buffer: Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    ),
  })
  const url = await page.locator('.image-tray img').getAttribute('src')
  assert.match(url, /^\/api\/images\/[a-f0-9]{64}$/)
  return url
}

test('A preview exposes image references but sends no model request or private attachment bytes', async (t) => {
  const { page, inspect, calls } = await setup(t)
  const url = await attachImage(page)
  const data = await inspect()
  assert.deepEqual(data.messages.findLast((m) => m.role === 'user').content, [
    { type: 'text', text: 'visible body' },
    { type: 'image_url', image_url: { url } },
  ])
  assert.equal(calls.length, 0)
  assert.equal(
    await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]).includes('visible body')),
    false,
  )
})

for (const messageMode of ['singleSystem', 'preserve']) {
  test(`Request preview preserves ${messageMode} roles and tool declarations without adding a placeholder`, async (t) => {
    const { page, inspect, calls, button } = await setup(t, { tools: true, messageMode })
    const expected = await inspect()
    assert.equal(expected.tools[0].function.name, 'set_variable')
    assert.ok(expected.messages.every((m) => m.content !== ''))
    await button('发送').click()
    await page.locator('article[data-id] .prose').getByText('Delivered').waitFor()
    assert.deepEqual(expected, calls[0])
  })
}

test('Single-system projection keeps post-history text and image order in the preview and request', async (t) => {
  const { page, inspect, calls, button, base } = await setup(t, { messageMode: 'singleSystem' })
  const url = await attachImage(page)
  const expected = await inspect()
  const last = expected.messages.at(-1)
  assert.equal(last.role, 'user')
  assert.match(
    last.content
      .filter((part) => part.type === 'text')
      .map((part) => part.text)
      .join(''),
    /visible body\nA brief reply\./,
  )
  const image = last.content.find((part) => part.type === 'image_url')
  assert.equal(image.image_url.url, url)
  assert.equal(calls.length, 0)
  await button('发送').click()
  await page.locator('article[data-id] .prose').getByText('Delivered').waitFor()
  const file = await apiFetch(base + url)
  image.image_url.url = `data:${file.headers.get('content-type')};base64,${Buffer.from(await file.arrayBuffer()).toString('base64')}`
  assert.deepEqual(expected, calls[0])
})
