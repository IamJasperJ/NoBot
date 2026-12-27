import assert from 'node:assert/strict'
import { test } from 'node:test'
import { apiFetch, fixture } from './fixture.mjs'

async function group(t) {
  const calls = []
  const { page, base, post } = await fixture(t, async (req, res) => {
    if (req.url !== '/v1/chat/completions') return res.writeHead(404).end()
    let input = ''
    for await (const chunk of req) input += chunk
    calls.push(JSON.parse(input))
    const output = {
      id: 'chatcmpl-group',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'group',
      choices: [{ index: 0, delta: { role: 'assistant', content: `reply-${calls.length}` }, finish_reason: 'stop' }],
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(`data: ${JSON.stringify(output)}\n\ndata: [DONE]\n\n`)
  })
  await post('/app-settings', { model: 'compatible/group' }, 'PATCH')
  const members = await Promise.all(['星', '月', '雪'].map((name) => post('/characters', { name })))
  const current = async () => (await (await apiFetch(`${base}/api/resume`)).json()).chat
  const button = (name) => page.getByRole('button', { name, exact: true })
  const draft = page.getByLabel('消息草稿')
  return { page, base, post, calls, members, current, button, draft }
}

test('Manual groups preview the selected speaker without sending a message or starting an unassigned job', async (t) => {
  const { page, base, post, calls, members, current, button, draft } = await group(t)
  await post('/worlds/1/chats', {
    roster: { actors: members.map((m) => m.id), muted: [members[1].id] },
    options: { mode: 'manual' },
  })
  const chat = await current()
  const target = chat.members.find((m) => m.data.name === '月')
  const previews = []
  page.on('request', (req) => {
    if (req.url().endsWith('/prompt-preview')) previews.push(req.postDataJSON().operation)
  })
  await page.goto(base)
  await draft.fill('Which door?')
  await button('写作工具').click()
  await button('预览提示词').click()
  const sheet = page.getByRole('dialog', { name: '预览提示词' })
  await sheet.getByLabel('指定发言人').selectOption({ label: '月' })
  await sheet
    .getByText(/预计输入/)
    .first()
    .waitFor()
  assert.deepEqual(previews, [{ type: 'ask', text: 'Which door?', target: target.id }])
  assert.equal(calls.length, 0)
  assert.equal((await current()).cursor.revision, chat.cursor.revision)
  await button('关闭').click()
  assert.equal(await draft.inputValue(), 'Which door?')
})

test('A new group starts in natural order. Rearranging and muting members preserves manual selection', async (t) => {
  const { page, base, calls, current, button, draft } = await group(t)
  await page.goto(base)
  await page.locator('nav').getByRole('button', { name: '角色管理' }).click()
  await button('发起群聊').click()
  for (const name of ['星', '月', '雪']) await button(`选择成员 · ${name}`).click()
  await button('开始群聊 · 3/12').click()
  await draft.waitFor()
  assert.equal((await current()).options.mode, 'natural')
  await button('会话菜单').click()
  await button('历史会话').click()
  const panel = page.locator('aside.panel')
  await panel.getByText('会话设置', { exact: true }).click()
  await panel.getByLabel('自然模式允许连续发言').check()
  await panel.getByRole('combobox', { name: '发言顺序', exact: true }).selectOption('manual')
  await panel.getByLabel('静音 · 雪').check()
  await button('上移 · 雪').click()
  assert.deepEqual(await panel.locator('.group-members .library-name').allTextContents(), ['星', '雪', '月'])
  await button('保存修改').click()
  await page.getByText('会话设置已保存', { exact: true }).waitFor()
  await button('关闭面板').click()
  const saved = await current()
  assert.equal(saved.options.mode, 'manual')
  assert.equal(saved.options.allowSelfReplies, true)
  assert.deepEqual(
    saved.members.map((m) => [m.data.name, m.muted]),
    [
      ['星', false],
      ['雪', true],
      ['月', false],
    ],
  )
  await page.getByLabel('选择图片', { exact: true }).setInputFiles({
    name: 'test.png',
    mimeType: 'image/png',
    buffer: Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    ),
  })
  await button('移除图片 1').waitFor()
  await button('写作工具').click()
  assert.ok(await button('私密批注').isDisabled())
  assert.ok(await button('旁白').isDisabled())
  await page.keyboard.press('Escape')
  await button('仅发送我的台词').click()
  await page.locator('article[data-id] .chat-images img').waitFor()
  assert.equal((await current()).messages.at(-1).images.length, 1)
  assert.equal(calls.length, 0)
  await draft.fill('夜深了。')
  await button('仅发送我的台词').click()
  await page.locator('article[data-id] .prose').filter({ hasText: '夜深了。' }).waitFor()
  assert.equal(calls.length, 0)
  await draft.fill('你呢？')
  await button('写作工具').click()
  await button('雪 · 发送并指定回复').click()
  await page.locator('article[data-id] .prose').filter({ hasText: 'reply-1' }).waitFor()
  const result = await current()
  assert.equal(result.messages.at(-1).speakerName, '雪')
  assert.equal(result.members[1].muted, true)
  assert.equal(calls.length, 1)
  await draft.fill('@月，请回答。')
  await button('发送').click()
  await page.locator('article[data-id] .prose').filter({ hasText: 'reply-2' }).waitFor()
  assert.equal((await current()).messages.at(-1).speakerName, '月')
})

test('Auto replies run only on request. Stopping between replies keeps finished lines and the unsent draft', async (t) => {
  const { page, base, post, calls, members, current, button, draft } = await group(t)
  const chat = await post('/worlds/1/chats', {
    roster: { actors: members.map((m) => m.id), muted: [] },
    options: { mode: 'all' },
  })
  await post(`/worlds/1/chats/${chat.id}/messages`, {
    revision: chat.revision,
    line: { kind: 'player', text: 'hello' },
  })
  await page.setViewportSize({ width: 380, height: 720 })
  await page.goto(base)
  await draft.fill('unsent')
  await button('写作工具').click()
  await button('自动接话').click()
  const dialog = page.getByRole('dialog', { name: '自动接话' })
  const count = dialog.getByLabel('回复条数')
  const delay = dialog.getByLabel('回复间隔（秒）')
  assert.equal(await delay.inputValue(), '5')
  await count.fill('9')
  await button('开始自动接话').click()
  assert.equal(await count.evaluate((el) => el.validity.rangeOverflow), true)
  assert.equal(calls.length, 0)
  await count.fill('2')
  await delay.fill('60')
  await button('开始自动接话').click()
  await page.locator('.composer output').filter({ hasText: '已完成 1 / 2' }).waitFor()
  await button('停止').click()
  await button('发送').waitFor()
  assert.equal(await draft.inputValue(), 'unsent')
  const result = await current()
  assert.deepEqual(
    result.messages.map((m) => m.content),
    ['hello', 'reply-1'],
  )
  assert.equal(calls.length, 1)
  assert.doesNotMatch(JSON.stringify(calls), /unsent/)
  await page.reload()
  await draft.waitFor()
  assert.equal((await current()).run, null)
  assert.equal(calls.length, 1)
})
