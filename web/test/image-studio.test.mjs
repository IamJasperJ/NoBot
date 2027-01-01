import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { answer } from './confirmation.mjs'
import { fixture } from './fixture.mjs'

async function studio(root, tool = false) {
  const dir = join(root, 'studio')
  await mkdir(dir)
  const input = {
    images: true,
    label: '画面提示词',
    submit: '开始生成',
    sources: ['character'],
    overrides: ['prefix'],
  }
  const manifest = {
    apiVersion: 1,
    id: 'studio',
    name: 'Studio',
    version: '1',
    settings: [{ key: 'prefix', type: 'text', label: '画风前缀', default: 'watercolor' }],
    actions: [
      { id: 'draw', placement: 'chat', label: '生成图片', input },
      { id: 'illustrate', placement: 'message', label: '为此消息配图', input },
    ],
  }
  await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest))
  await writeFile(
    join(dir, 'index.mjs'),
    `export function activate({ action, saveImage, sleep, hooks }) {
      if (${tool}) hooks.registerImageTool('draw', {
        name: 'draw', description: 'Draw a picture', parameters: { type: 'object', properties: {} },
        execute: () => '日落'
      })
      async function draw({ input, signal }) {
        await sleep(input === '停止测试' ? 6000 : 600, signal)
        if (input === '失败测试') return 'HTTP 400'
        const data = input === '日落'
          ? 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
          : 'R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw=='
        return { images: [saveImage(data)] }
      }
      action('draw', draw)
      action('illustrate', draw)
    }`,
  )
}

async function openStudio(t, mobile = false) {
  const { page, base, post } = await fixture(t, undefined, studio)
  const actor = await post('/characters', { name: '林月', description: '银发' })
  await post('/worlds/1/chats', {
    roster: { actors: [actor.id], muted: [] },
    options: {},
    history: ['湖畔', '长街'].map((mes) => JSON.stringify({ name: actor.name, is_user: false, mes })).join('\n'),
  })
  await post('/plugins/studio', { revision: 0, enabled: true, values: {} }, 'PUT')
  if (mobile) await page.setViewportSize({ width: 360, height: 700 })
  const requests = []
  page.on('request', (r) => {
    if (r.method() === 'POST' && /\/plugin-actions\/studio\/\w+\/images$/.test(r.url())) requests.push(r.postDataJSON())
  })
  await page.goto(base)
  const button = (name, scope = page) => scope.getByRole('button', { name, exact: true })
  const prompt = page.getByLabel('画面提示词')
  const draft = page.getByLabel('消息草稿')
  const tasks = page.locator('#chat .image-task')
  const submit = async (trigger) => {
    const accepted = page.waitForResponse(/\/plugin-actions\/studio\/\w+\/images$/)
    await trigger()
    const response = await accepted
    assert.equal(response.status(), 202)
    await page.getByRole('dialog').waitFor({ state: 'hidden' })
    return (await response.json()).id
  }
  return { page, button, prompt, draft, tasks, requests, submit }
}

test('Message illustrations persist under the target message, with earlier rounds available after reload', async (t) => {
  const { page, button, prompt, requests, submit } = await openStudio(t)
  const lines = page.locator('#chat article[data-id]')
  const line = lines.first()
  const task = line.locator('.image-task')
  const menu = button('消息操作', line)
  const illustrate = button('为此消息配图 · Studio', line)
  await menu.click()
  assert.equal(await illustrate.innerText(), '')
  const centers = await line.locator('.reply-actions button').evaluateAll((items) =>
    items.map((item) => {
      const { y, height } = item.getBoundingClientRect()
      return y + height / 2
    }),
  )
  assert(centers.length > 1 && Math.max(...centers) - Math.min(...centers) <= 1)

  const id = await submit(() => illustrate.click())
  assert.equal(requests[0].input, '湖畔')
  assert.equal(requests[0].messageId, Number(await line.getAttribute('data-id')))
  const original = await task.locator('img').getAttribute('src')
  assert.equal(await page.getByRole('dialog').count(), 0)
  await button('编辑提示词', task).click()
  assert.equal(await prompt.inputValue(), '湖畔')
  await page.getByText('添加素材', { exact: true }).click()
  await page.getByLabel('追加到末尾').check()
  await button('角色描述').click()
  await button('撤回上一步文本').waitFor()
  assert.equal(await prompt.inputValue(), '湖畔\n林月\n银发')
  await button('撤回上一步文本').click()
  assert.equal(await prompt.inputValue(), '湖畔')

  await page.getByText('仅调整本次参数').click()
  await page.getByLabel('画风前缀').fill('')
  await prompt.fill('日落')
  await submit(() => button('开始生成').click())
  assert.equal(requests[1].id, id)
  assert.equal(requests[1].overrides.prefix, '')
  const sunset = await task.locator(`img:not([src="${original}"])`).getAttribute('src')
  await page.reload()
  await task.locator(`img[src="${sunset}"]`).waitFor()
  assert.equal(await lines.last().locator('.image-task').count(), 0)
  assert.equal(await task.count(), 1)
  await button('上一轮', task).click()
  await task.locator(`img[src="${original}"]`).waitFor()
  await button('下一轮', task).click()
  await task.locator(`img[src="${sunset}"]`).waitFor()
  await menu.click()
  await illustrate.click()
  assert.equal(await prompt.inputValue(), '日落')
  assert.equal(requests.length, 2)
  await button('关闭').click()
  await submit(() => button('再来一张', task).click())
  assert.equal(requests[2].id, id)
  assert.equal(requests[2].input, '日落')
  await button('停止等待', task).waitFor({ state: 'hidden' })
  assert.equal(await task.count(), 1)
  await button('删除这组图片', task).click()
  await answer(page, '删除这组图片？', '确认')
  await task.waitFor({ state: 'detached' })
  await page.reload()
  await page.locator('.draft').waitFor()
  assert.equal(await task.count(), 0)
})

test('Quick generation stays inline, keeps the composer usable and survives a refresh', async (t) => {
  const { page, button, draft, tasks, submit, requests } = await openStudio(t, true)
  const trigger = button('添加图片')
  const upload = button('上传图片')
  await trigger.click()
  await upload.waitFor()
  const bounds = await button('角色全身').boundingBox()
  assert(bounds.y + bounds.height <= (await trigger.boundingBox()).y)
  const chooser = page.waitForEvent('filechooser')
  await upload.click()
  assert.equal((await chooser).isMultiple(), true)
  assert.deepEqual(requests, [])

  await trigger.click()
  await submit(() => button('角色全身').click())
  await button('停止等待').waitFor()
  assert.equal(requests[0].source, 'character')
  assert.equal(requests[0].input, undefined)
  await draft.fill('照常聊天')
  await button('会话菜单').click()
  await page.keyboard.press('Escape')
  assert.equal(await draft.inputValue(), '照常聊天')
  await page.reload()
  await tasks.locator('img').waitFor()
  assert.equal(await page.getByRole('dialog').count(), 0)
  assert.equal(requests.length, 1)
  await trigger.click()
  await submit(() => button('角色全身').click())
  await tasks.locator('img').nth(1).waitFor()
  assert.equal(await tasks.count(), 2)
  assert.equal(requests[1].id, undefined)
})

test('Custom prompts leave the editor on submit and report failed redraws in chat', async (t) => {
  const { page, button, prompt, draft, tasks, submit, requests } = await openStudio(t, true)
  await button('添加图片').click()
  await button('自定义提示词').click()
  await prompt.fill('日落')
  const id = await submit(() => prompt.press('Control+Enter'))
  await button('停止等待').waitFor()
  await draft.fill('新草稿')
  const original = await tasks.locator('img').getAttribute('src')
  assert.equal(await page.getByRole('dialog').count(), 0)
  await button('编辑提示词', tasks).click()
  await prompt.fill('失败测试')
  await submit(() => button('开始生成').click())
  await page.locator('#chat').getByRole('alert').filter({ hasText: 'HTTP 400' }).waitFor()
  assert.equal(requests[1].id, id)
  assert.equal(await page.getByRole('dialog').count(), 0)
  assert.equal(await draft.inputValue(), '新草稿')
  assert.equal(await tasks.evaluate((el) => el.scrollWidth - el.clientWidth), 0)
  await button('编辑提示词', tasks).click()
  assert.equal(await prompt.inputValue(), '失败测试')
  assert.equal(await page.locator('dialog a[download]').getAttribute('href'), original)
  assert.equal(requests.length, 2)
})

test('Stopping an image task leaves no generated image after reload', async (t) => {
  const { page, button, prompt, tasks, submit, requests } = await openStudio(t)
  await button('添加图片').click()
  await button('自定义提示词').click()
  await prompt.fill('停止测试')
  await submit(() => button('开始生成').click())
  const stopped = page.waitForResponse('**/generated-images/tasks/*')
  await button('停止等待').click()
  assert.equal((await stopped).status(), 200)
  await button('停止等待').waitFor({ state: 'hidden' })
  const fetched = page.waitForResponse('**/generated-images?from=*')
  await page.reload()
  assert.deepEqual(await (await fetched).json(), { images: [], tasks: [] })
  await page.getByLabel('消息草稿').waitFor()
  assert.equal(await button('停止等待').count(), 0)
  assert.equal(await tasks.locator('img').count(), 0)
  assert.equal(requests.length, 1)
})

test('Image tools refresh the feed on submission without polling during text generation', {
  timeout: 30000,
}, async (t) => {
  const pending = [Promise.withResolvers(), Promise.withResolvers()]
  let calls = 0
  const { page, base, post } = await fixture(
    t,
    (_, res) => {
      pending[calls++].resolve((delta, finish_reason) => {
        const packet = { choices: [{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason }] }
        res
          .writeHead(200, { 'content-type': 'text/event-stream' })
          .end(`data: ${JSON.stringify(packet)}\n\ndata: [DONE]\n\n`)
      })
    },
    (root) => studio(root, true),
  )
  await post('/plugins/studio', { revision: 0, enabled: true, values: {} }, 'PUT')
  await post('/worlds/1/chats', { roster: { actors: [], muted: [] }, options: { model: 'compatible/test' } })
  let loads = 0
  page.on('request', (req) => {
    if (new URL(req.url()).pathname.endsWith('/generated-images')) loads++
  })
  const initial = page.waitForResponse('**/generated-images?from=*')
  await page.goto(base)
  await initial
  await page.getByLabel('消息草稿').fill('Draw it')
  await page.getByRole('button', { name: '发送', exact: true }).click()
  const send = await pending[0].promise
  const before = loads
  await new Promise((resolve) => setTimeout(resolve, 1400))
  assert.equal(loads, before)
  const feed = page.waitForResponse('**/generated-images?from=*')
  send(
    { tool_calls: [{ index: 0, id: 'tool_1', type: 'function', function: { name: 'draw', arguments: '{}' } }] },
    'tool_calls',
  )
  const data = await (await feed).json()
  assert.equal((data.tasks[0] ?? data.images[0])?.origin, 'tool')
  const finish = await pending[1].promise
  finish({ content: 'Picture ready' }, 'stop')
  await page.locator('#chat article[data-id] .prose').filter({ hasText: 'Picture ready' }).waitFor()
  await page.locator('#chat .image-task img').first().waitFor()
})

test('Image pages follow the history window and only the editor fetches full rounds', async (t) => {
  const { base, post, page } = await fixture(t, undefined, studio)
  await post('/plugins/studio', { revision: 0, enabled: true, values: {} }, 'PUT')
  const actor = await post('/characters', { name: 'Guide' })
  const history = Array.from({ length: 65 }, (_, i) =>
    JSON.stringify({ name: 'Guide', is_user: false, mes: `line ${i}` }),
  ).join('\n')
  const chat = await post('/worlds/1/chats', { roster: { actors: [actor.id], muted: [] }, options: {}, history })
  const path = `/worlds/1/chats/${chat.id}`
  const ticket = await post(`${path}/plugin-actions/studio/illustrate/images`, {
    revision: chat.revision,
    messageId: 1,
    input: 'private prompt',
  })
  const loaded = []
  page.on('response', (r) => {
    if (r.url().includes('/generated-images')) loaded.push(new URL(r.url()))
  })
  await page.goto(base)
  const button = (name) => page.getByRole('button', { name, exact: true })
  await button('加载更早的消息').waitFor()
  await page.waitForFunction(async () => (await (await fetch('/api/activity')).json()).length === 0)
  await button('加载更早的消息').click()
  const image = page.locator('article[data-id="1"] .image-task')
  await image.scrollIntoViewIfNeeded()
  await image.locator('img').waitFor()
  assert.ok(loaded.some((u) => u.searchParams.has('before')))
  assert.ok(!loaded.some((u) => u.pathname.endsWith(ticket.id)))
  await image.getByRole('button', { name: '编辑提示词' }).click()
  const field = page.getByRole('dialog').getByLabel('画面提示词')
  await field.waitFor()
  assert.equal(await field.inputValue(), 'private prompt')
  assert.equal(loaded.filter((u) => u.pathname.endsWith(ticket.id)).length, 1)
})

test('An account task can be cancelled from the inspector without losing a new draft', async (t) => {
  const { page, button, prompt, draft, submit } = await openStudio(t)
  await button('添加图片').click()
  await button('自定义提示词').click()
  await prompt.fill('停止测试')
  await submit(() => button('开始生成').click())
  await button('停止等待').waitFor()
  await draft.fill('keep writing')
  const done = page.waitForResponse((r) => r.request().method() === 'DELETE' && r.url().includes('/api/activity/'))
  await button('停止任务', page.locator('.tracker')).click()
  assert.ok((await done).ok())
  await button('停止等待').waitFor({ state: 'detached' })
  assert.equal(await draft.inputValue(), 'keep writing')
})
