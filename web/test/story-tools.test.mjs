import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { answer } from './confirmation.mjs'
import { apiFetch, fixture } from './fixture.mjs'

async function story(t) {
  const calls = []
  const tasks = []
  const { base, page, post } = await fixture(t, async (req, res) => {
    let raw = ''
    for await (const packet of req) raw += packet
    calls.push(JSON.parse(raw))
    const event = {
      id: 'demo',
      object: 'chat.completion.chunk',
      model: 'test',
      created: 1,
      choices: [{ index: 0, delta: { role: 'assistant', content: tasks.shift() ?? 'Result' }, finish_reason: 'stop' }],
    }
    res
      .writeHead(200, { 'content-type': 'text/event-stream' })
      .end(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`)
  })
  await post('/app-settings', { model: 'compatible/test' }, 'PATCH')
  const actor = await post('/characters', { name: 'Ada', greeting: 'A beginning' })
  const cursor = await post('/worlds/1/chats', {
    roster: { actors: [actor.id], muted: [] },
    options: { title: 'Notebook' },
    history: [
      { is_user: true, name: 'Reader', mes: 'Hi' },
      { is_user: false, name: 'Ada', mes: 'First', swipes: ['First', 'Other'], swipe_id: 0 },
    ]
      .map((v) => JSON.stringify(v))
      .join('\n'),
  })
  const path = `/worlds/1/chats/${cursor.id}`
  const get = async (sub = '') => (await apiFetch(`${base}/api${path}${sub}`)).json()
  const button = (name, scope = page) => scope.getByRole('button', { name, exact: true })
  const dialog = page.getByRole('dialog')
  const tools = async (name) => {
    await button('写作工具').click()
    await button(name).click()
  }
  const menu = async (name) => {
    await button('会话菜单').click()
    await button(name).click()
  }
  const draft = page.locator('.draft')
  await page.goto(base)
  await page.locator('#chat .prose').getByText('First', { exact: true }).waitFor()
  return { page, base, post, actor, cursor, path, get, button, dialog, tools, menu, draft, tasks, calls }
}

test('Summary drafts need explicit acceptance, follow swipes and never replace the pending chat text', async (t) => {
  const { page, menu, dialog, button, draft, get, tasks, calls } = await story(t)
  await draft.fill('Leave this alone')
  tasks.push('First draft')
  await menu('剧情摘要')
  await button('生成摘要').click()
  await dialog.getByText('待确认的摘要').waitFor()
  const text = dialog.getByLabel('摘要正文')
  assert.equal(await text.inputValue(), 'First draft')
  assert.equal(await get('/summary'), null)
  assert.equal((await get()).messages.length, 2)
  await text.fill('Reviewed')
  await button('保存摘要').click()
  await dialog.waitFor({ state: 'detached' })
  assert.equal((await get('/summary')).text, 'Reviewed')
  await page.locator('.tracker').getByText('已采纳的摘要').click()
  await page.locator('.tracker').getByText('Reviewed').waitFor()
  await button('下一版').click()
  await page.locator('#chat').getByText('Other', { exact: true }).waitFor()
  await page
    .locator('.tracker')
    .getByText(/暂无摘要/)
    .waitFor()
  assert.equal(await get('/summary'), null)
  await button('上一版').click()
  await page.locator('.tracker').getByText('Reviewed').waitFor()
  await menu('剧情摘要')
  await button('清除摘要').click()
  await answer(page, '清除剧情摘要？', '清除')
  await dialog.waitFor({ state: 'detached' })
  assert.equal(await get('/summary'), null)
  assert.equal(await draft.inputValue(), 'Leave this alone')
  assert.equal(calls.length, 1)
})

test('A summary draft stays available for copying if its destination has changed', async (t) => {
  const { page, menu, button, dialog, tasks, get } = await story(t)
  await menu('剧情摘要')
  const generate = button('生成摘要')
  await generate.waitFor()
  await page.route('**/summary?*', (route) => route.fulfill({ status: 409, json: { error: 'Changed in another tab' } }))
  tasks.push('Keep this draft')
  await generate.click()
  await dialog.getByText('Changed in another tab').waitFor()
  assert.equal(await dialog.getByLabel('摘要正文').inputValue(), 'Keep this draft')
  assert.ok(await button('保存摘要').isDisabled())
  assert.equal(await get('/summary'), null)
})

test('Manual character lines are attributed without generating, and a guided impersonation is draft-only', async (t) => {
  const { page, tools, dialog, button, draft, get, tasks, calls } = await story(t)
  await draft.fill('Not a question')
  await tools('以角色身份写入')
  await button('写入角色台词').click()
  await page.locator('article[data-id]').getByText('Not a question', { exact: true }).waitFor()
  assert.equal((await get()).messages.at(-1).kind, 'character')
  assert.equal((await get()).messages.at(-1).speakerName, 'Ada')
  assert.equal(calls.length, 0)
  tasks.push('Can we go now?')
  await tools('代拟我的台词')
  await dialog.getByLabel('代写要求（可选）').fill('Ask about leaving')
  await button('生成代写草稿').click()
  await button('使用代写结果').click()
  assert.equal(await draft.inputValue(), 'Can we go now?')
  assert.equal(calls.length, 1)
  assert.match(JSON.stringify(calls[0].messages), /Ask about leaving/)
  assert.equal((await get()).messages.length, 3)
})

test('A saved quick reply keeps its arguments literal, and a command run starts one server job', async (t) => {
  const { page, draft, tools, dialog, button, get, tasks, calls } = await story(t)
  await tools('命令与快捷回复')
  await button('管理模板').click()
  await button('添加快捷回复').click()
  await dialog.getByLabel('模板名称 1').fill('Stage')
  await dialog.getByLabel('模板内容 1').fill('/sys {{input}}')
  await button('添加快捷回复').click()
  await dialog.getByLabel('模板名称 2').fill('Stage')
  await dialog.getByLabel('模板内容 2').fill('{{input}}')
  assert.ok(await button('保存快捷回复').isDisabled())
  await dialog.getByLabel('模板名称 2').fill('Talk')
  await button('保存快捷回复').click()
  await dialog.waitFor({ state: 'detached' })
  await page.reload()
  await tools('命令与快捷回复')
  await dialog.getByLabel('输入参数').fill('/auto 8')
  await button('执行快捷回复').click()
  await page.locator('article[data-id]').getByText('/auto 8', { exact: true }).waitFor()
  assert.equal((await get()).messages.at(-1).kind, 'narrator')
  assert.equal(calls.length, 0)
  tasks.push('/setvar sent false')
  const posts = []
  page.on('request', (r) => {
    if (r.method() === 'POST') posts.push(new URL(r.url()).pathname)
  })
  await draft.fill('Separate input')
  await tools('命令与快捷回复')
  await dialog.getByLabel('选择快捷回复').selectOption('Talk')
  await dialog.getByLabel('输入参数').fill('Question')
  await button('执行快捷回复').click()
  await page.locator('article[data-id]').getByText('/setvar sent false', { exact: true }).waitFor()
  assert.deepEqual((await get('/variables')).entries, [])
  assert.equal(calls.length, 1)
  assert.equal(await draft.inputValue(), 'Separate input')
  assert.equal(posts.filter((p) => p.endsWith('/runs')).length, 1)
  assert.equal(posts.filter((p) => p.endsWith('/commands')).length, 1)
})

test('Typed slash commands require confirmation. An unknown command stays editable instead of calling the model', async (t) => {
  const { page, draft, dialog, button, get, tasks, calls } = await story(t)
  await draft.fill('/setvar key 5')
  await button('发送').click()
  await button('执行命令').waitFor()
  assert.deepEqual((await get('/variables')).entries, [])
  await button('执行命令').click()
  await dialog.waitFor({ state: 'detached' })
  assert.equal((await get('/variables')).entries[0].value, '5')
  assert.equal(await draft.inputValue(), '')
  await draft.fill('/unknown')
  await button('发送').click()
  await button('执行命令').click()
  await dialog.getByRole('alert').waitFor()
  assert.equal(calls.length, 0)
  tasks.push('Literal reply')
  await button('按原文发送').click()
  await page.locator('#chat article[data-id]').getByText('Literal reply', { exact: true }).waitFor()
  assert.equal(calls.length, 1)
  assert.equal((await get()).messages.at(-2).content, '/unknown')
})

test('An earlier reply can be regenerated without losing the original continuation', async (t) => {
  const { page, draft, button, get, tasks, calls, menu } = await story(t)
  tasks.push('Following', 'Alternative')
  await draft.fill('Second')
  await button('发送').click()
  await page.locator('#chat article[data-id]').getByText('Following', { exact: true }).waitFor()
  const first = page.locator('article').filter({ hasText: 'First' })
  await button('消息操作', first).click()
  await button('从此处重新生成', first).click()
  await page.locator('#chat article[data-id]').getByText('Alternative', { exact: true }).waitFor()
  assert.deepEqual(
    (await get()).messages.map((m) => m.content),
    ['Hi', 'Alternative'],
  )
  const selected = (await get()).cursor
  await menu('剧情分支')
  const path = page.getByRole('dialog').locator('.variant-row').filter({ hasText: 'Following' })
  await button('对比状态', path).click()
  await page.getByText('会话共享变量没有变化', { exact: true }).waitFor()
  assert.deepEqual((await get()).cursor, selected)
  await page.getByRole('dialog').getByRole('button').filter({ hasText: 'Following' }).click()
  await page.locator('#chat').getByText('Following', { exact: true }).waitFor()
  assert.equal(calls.length, 2)
})

test('A custom PNG cover exports the chosen version without changing the original card', async (t) => {
  const { page, button, base, actor } = await story(t)
  await button('角色管理', page.locator('nav')).click()
  await button('编辑资料 · Ada').click()
  await button('导出角色卡').click()
  await page.getByLabel('导出原卡', { exact: true }).selectOption('3')
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64',
  )
  const download = page.waitForEvent('download')
  await page.getByLabel('选择导出封面').setInputFiles({ name: 'cover.png', mimeType: 'image/png', buffer: png })
  const bytes = await readFile(await (await download).path())
  assert.ok(bytes.includes(Buffer.from('ccv3')))
  const card = await (await apiFetch(`${base}/api/characters/${actor.id}`)).json()
  assert.equal(card.avatar, null)
})

test('Removing the last turn confirms the branch impact and keeps the prompt until the last alternative is gone', async (t) => {
  const { page, button, get } = await story(t)
  const undo = async () => {
    const row = page.locator('#chat article[data-author=assistant]').last()
    await button('消息操作', row).click()
    await button('撤回本轮问答', row).click()
  }
  await undo()
  const dialog = page.getByRole('dialog', { name: '撤回本轮问答' })
  await dialog.getByText(/保留提问/).waitFor()
  assert.match(await dialog.innerText(), /将删除的消息数 · 1/)
  await button('取消', dialog).click()
  assert.equal((await get()).messages.length, 2)
  await undo()
  assert.match(await answer(page, '撤回本轮问答', '确认撤回'), /历史会话 → 会话版本/)
  await page.locator('#chat').getByText('Other', { exact: true }).waitFor()
  assert.deepEqual(
    (await get()).messages.map((m) => m.content),
    ['Hi', 'Other'],
  )
  await undo()
  await dialog.getByText(/唯一的回复/).waitFor()
  assert.match(await dialog.innerText(), /将删除的消息数 · 2/)
  await answer(page, '撤回本轮问答', '确认撤回')
  await page.locator('#chat article').first().waitFor({ state: 'detached' })
  assert.equal((await get()).messages.length, 0)
})

test('Inspecting, copying and forking an alternate never switches the original branch', async (t) => {
  const { page, base, button, dialog, get, calls } = await story(t)
  const original = await get()
  const reads = []
  page.on('request', (r) => {
    if (r.url().includes('/alternatives/')) reads.push(r.url())
  })
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', {
      value: {
        writeText: async (text) => {
          window.copiedText = text
        },
      },
    })
  })
  await button('查看备选').click()
  await button('展开全文 2', dialog).waitFor()
  assert.equal(reads.length, 0)
  await button('展开全文 2', dialog).click()
  await dialog.getByText('Other', { exact: true }).waitFor()
  await button('复制正文', dialog).click()
  await dialog.getByText('已复制').waitFor()
  assert.equal(await page.evaluate(() => window.copiedText), 'Other')
  assert.equal(reads.length, 1)
  assert.deepEqual((await get()).cursor, original.cursor)
  await button('从此备选另开会话', dialog).click()
  await dialog.getByLabel('新会话标题').fill('Alternate ending')
  await button('创建独立会话', dialog).click()
  await page.locator('.breadcrumb').filter({ hasText: 'Alternate ending' }).waitFor()
  const { chat } = await (await apiFetch(`${base}/api/resume`)).json()
  assert.notEqual(chat.cursor.id, original.cursor.id)
  assert.deepEqual(
    chat.messages.map((m) => m.content),
    ['Hi', 'Other'],
  )
  assert.deepEqual((await get()).cursor, original.cursor)
  assert.equal(calls.length, 0)
})

test('A named fork copies only the selected passage and keeps the original intact', async (t) => {
  const { page, base, button, dialog, get, cursor } = await story(t)
  const row = page.locator('#chat article').first()
  await button('消息操作', row).click()
  await button('从这里另开会话', row).click()
  await dialog.getByLabel('新会话标题').fill('An alternative')
  await button('创建独立会话').click()
  await page.locator('.breadcrumb').filter({ hasText: 'An alternative' }).waitFor()
  const { chat } = await (await apiFetch(`${base}/api/resume`)).json()
  assert.notEqual(chat.cursor.id, cursor.id)
  assert.deepEqual(
    chat.messages.map((m) => m.content),
    ['Hi'],
  )
  assert.equal((await get()).messages.length, 2)
})

test('Prompt preview distinguishes normal input, swipe, continuation and summary without making a model call', async (t) => {
  const { page, draft, button, dialog, tools, calls, get } = await story(t)
  await draft.fill('Unsent prompt preview')
  await tools('预览提示词')
  const selector = dialog.getByLabel('预览操作')
  await dialog.getByText('预计输入', { exact: false }).first().waitFor()
  for (const [label, type] of [
    ['生成备选', 'retry'],
    ['续写', 'continue'],
    ['剧情摘要', 'summarize'],
    ['代拟我的台词', 'impersonate'],
  ]) {
    const request = page.waitForRequest((r) => r.url().endsWith('/prompt-preview'))
    await selector.selectOption({ label })
    const data = (await request).postDataJSON()
    assert.equal(data.operation.type, type)
    assert.doesNotMatch(JSON.stringify(data.operation), /Unsent prompt preview/)
    await dialog.getByText('预计输入', { exact: false }).first().waitFor()
  }
  await button('关闭', dialog).click()
  assert.equal(calls.length, 0)
  assert.equal((await get()).messages.length, 2)
  assert.equal(await draft.inputValue(), 'Unsent prompt preview')
})

test('A failed job exposes the prompt report on demand without replaying the model or saving a turn', async (t) => {
  const { base, page, post } = await fixture(t, (req, res) => {
    req.resume()
    res
      .writeHead(503, { 'content-type': 'application/json' })
      .end(JSON.stringify({ error: { message: 'private rejected' } }))
  })
  await post('/app-settings', { model: 'compatible/mock' }, 'PATCH')
  const actor = await post('/characters', { name: 'Actor', greeting: 'Hi' })
  await post('/worlds/1/chats', { roster: { actors: [actor.id], muted: [] }, options: {} })
  const requests = []
  page.on('request', (r) => requests.push(new URL(r.url()).pathname))
  await page.goto(base)
  const draft = page.locator('.draft')
  await draft.fill('Test input')
  const button = (name) => page.getByRole('button', { name, exact: true })
  await button('发送').click()
  await button('展开详情').click()
  await button('查看本次请求记录').waitFor()
  assert.equal(requests.filter((p) => p.endsWith('/prompts')).length, 0)
  await button('查看本次请求记录').click()
  const dialog = page.getByRole('dialog', { name: '查看生成详情' })
  await dialog.getByText('预计输入', { exact: false }).first().waitFor()
  assert.doesNotMatch(await dialog.innerText(), /private rejected|local-web-test/)
  assert.equal(requests.filter((p) => p.endsWith('/prompts')).length, 1)
  assert.equal(requests.filter((p) => p.endsWith('/runs')).length, 1)
  await button('关闭').click()
  assert.equal(await draft.inputValue(), 'Test input')
  const { chat } = await (await apiFetch(`${base}/api/resume`)).json()
  assert.equal(chat.messages.length, 1)
})
