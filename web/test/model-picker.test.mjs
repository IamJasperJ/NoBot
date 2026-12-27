import assert from 'node:assert/strict'
import { test } from 'node:test'
import { apiFetch, fixture } from './fixture.mjs'

async function setup(t) {
  const calls = []
  const { page, base, post } = await fixture(t, async (req, res) => {
    if (req.method === 'GET') return res.end(JSON.stringify({ data: [{ id: 'one' }, { id: 'vendor/two' }] }))
    const data = []
    for await (const packet of req) data.push(packet)
    calls.push(JSON.parse(Buffer.concat(data)).model)
    res
      .writeHead(503, { 'content-type': 'application/json' })
      .end(JSON.stringify({ error: { message: 'private-error' } }))
  })
  await post('/app-settings', { model: 'compatible/one' }, 'PATCH')
  const actor = await post('/characters', { name: 'A', greeting: 'Hello' })
  const cursor = await post('/worlds/1/chats', { roster: { actors: [actor.id], muted: [] }, options: {} })
  await page.goto(base)
  const button = (name) => page.getByRole('button', { name, exact: true })
  const picker = button('切换会话模型')
  const draft = page.locator('.draft')
  await picker.waitFor()
  const get = async (path) => (await apiFetch(`${base}/api${path}`)).json()
  return { page, picker, draft, button, post, get, cursor, calls }
}

test('Selecting a model changes only its chat, preserves draft and reuses the current page and discovery', async (t) => {
  const { page, picker, draft, button, get, cursor, calls } = await setup(t)
  const requests = []
  page.on('request', (r) => requests.push([r.method(), new URL(r.url()).pathname]))
  await draft.fill('a new thought')
  await picker.click()
  const card = page.locator('.model-entry').filter({ hasText: 'vendor/two' })
  await card.getByRole('button', { name: '收藏模型' }).click()
  await card.getByRole('button', { name: '取消收藏模型' }).waitFor()
  await card.getByRole('button', { name: '编辑模型别名' }).click()
  await page.getByLabel('模型别名', { exact: true }).fill('Evening')
  await button('保存').click()
  await card.getByText('Evening', { exact: true }).click()
  await picker.filter({ hasText: 'Evening' }).waitFor()
  assert.equal(await draft.inputValue(), 'a new thought')
  const selected = await get('/resume')
  assert.equal(selected.chat.cursor.id, cursor.id)
  assert.equal(selected.chat.options.model, 'compatible/vendor/two')
  assert.equal((await get('/app-settings')).model, 'compatible/one')
  assert.equal(requests.filter(([, path]) => path.endsWith('/resume')).length, 0)
  assert.deepEqual(calls, [])
  await picker.click()
  await page.keyboard.press('Escape')
  await picker.click()
  await button('跟随默认 · compatible/one').click()
  await picker.filter({ hasText: '跟随默认' }).waitFor()
  assert.equal((await get('/resume')).chat.options.model, null)
  assert.equal(requests.filter(([, path]) => path.endsWith('/models')).length, 1)
  assert.equal(requests.filter(([, path]) => path.endsWith('/resume')).length, 0)
  await page.setViewportSize({ width: 360, height: 640 })
  await page.reload()
  await picker.click()
  await page.getByRole('searchbox').fill('even')
  await card.getByText('Evening', { exact: true }).waitFor()
  assert.ok(await page.locator('.model-popup').evaluate((n) => n.scrollWidth <= n.clientWidth))
  await button('取消收藏模型').click()
  await button('收藏模型').waitFor()
  assert.deepEqual(
    (await get('/providers')).library.find((l) => l.model === 'compatible/vendor/two'),
    { model: 'compatible/vendor/two', favorite: false, alias: 'Evening', recent: true },
  )
  assert.deepEqual(calls, [])
})

test('A changed chat model invalidates the old retry without sending or losing the failed draft', async (t) => {
  const { page, picker, draft, button, calls } = await setup(t)
  await draft.fill('Please keep this')
  await button('发送').click()
  await button('重试生成').waitFor()
  assert.deepEqual(calls, ['one'])
  await picker.click()
  await button('compatible/vendor/two').click()
  await picker.filter({ hasText: 'vendor/two' }).waitFor()
  await button('重试生成').waitFor({ state: 'detached' })
  assert.equal(await draft.inputValue(), 'Please keep this')
  assert.deepEqual(calls, ['one'])
  await button('发送').click()
  await button('重试生成').waitFor()
  assert.deepEqual(calls, ['one', 'vendor/two'])
  assert.doesNotMatch(await page.locator('.toast[data-kind="error"]').innerText(), /private-error/)
})

test('A manual retry rejects a default model changed in a second tab, before another provider request', async (t) => {
  const { draft, button, calls, post, page } = await setup(t)
  await draft.fill('Question')
  await button('发送').click()
  await button('重试生成').waitFor()
  await post('/app-settings', { model: 'compatible/vendor/two' }, 'PATCH')
  const response = page.waitForResponse((r) => r.url().endsWith('/runs') && r.request().method() === 'POST')
  await button('重试生成').click()
  const conflict = await response
  assert.equal(conflict.status(), 409)
  assert.equal(conflict.request().postDataJSON().expectedModel, 'compatible/one')
  await page.locator('.model-trigger').filter({ hasText: 'vendor/two' }).waitFor()
  assert.equal(await draft.inputValue(), 'Question')
  assert.deepEqual(calls, ['one'])
})

test('Two connections serving the same model have independent labels, favorites and request routes', async (t) => {
  const sent = []
  const { page, post, base, modelURL } = await fixture(t, async (req, res) => {
    if (req.method === 'GET') return res.end(JSON.stringify({ data: [{ id: 'vendor/common' }] }))
    let raw = ''
    for await (const chunk of req) raw += chunk
    sent.push([JSON.parse(raw).model, req.headers.authorization])
    res.writeHead(503, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: 'private' } }))
  })
  const one = await post('/endpoints', { name: 'Alpha', baseUrl: modelURL, apiKey: 'alpha-only' })
  const two = await post('/endpoints', { name: 'Beta', baseUrl: modelURL, apiKey: 'beta-only' })
  await post('/app-settings', { model: `${one.id}/vendor/common` }, 'PATCH')
  await post('/model-library', { model: `${one.id}/vendor/common`, alias: 'Writing', favorite: true }, 'PATCH')
  await post('/model-library', { model: `${two.id}/vendor/common`, alias: 'Testing', favorite: true }, 'PATCH')
  const actor = await post('/characters', { name: 'Guide', greeting: 'Welcome' })
  await post('/worlds/1/chats', { roster: { actors: [actor.id], muted: [] }, options: {} })
  await page.goto(base)
  const picker = page.getByRole('button', { name: '切换会话模型' })
  await picker.filter({ hasText: 'Writing · Alpha · vendor/common' }).click()
  const list = page.locator('.model-options')
  assert.equal(await list.getByRole('button', { name: '取消收藏模型', exact: true }).count(), 2)
  await list.getByText('Testing', { exact: true }).click()
  await picker.filter({ hasText: 'Testing · Beta · vendor/common' }).waitFor()
  await page.locator('.draft').fill('Hello')
  await page.getByRole('button', { name: '发送', exact: true }).click()
  await page.getByRole('button', { name: '展开详情' }).click()
  const text = await page.locator('.reading').innerText()
  assert.match(text, /Beta · vendor\/common/)
  assert.doesNotMatch(text, /endpoint-|alpha-only|beta-only/)
  assert.deepEqual(sent, [['vendor/common', 'Bearer beta-only']])
})

test('Changing a model refreshes display macros on earlier pages without rewriting messages', async (t) => {
  const { page, post, base } = await fixture(t, (_req, res) =>
    res.end(JSON.stringify({ data: [{ id: 'first' }, { id: 'second' }] })),
  )
  const actor = await post('/characters', { name: 'A' })
  await post('/app-settings', { model: 'compatible/first' }, 'PATCH')
  const chat = await post('/worlds/1/chats', {
    roster: { actors: [actor.id], muted: [] },
    options: {},
    history: Array.from({ length: 65 }, (_, i) =>
      JSON.stringify({ name: 'A', is_user: false, mes: `story ${i}` }),
    ).join('\n'),
  })
  await post(`/worlds/1/chats/${chat.id}/regex`, {
    revision: 0,
    rule: {
      name: 'Label',
      pattern: 'story',
      replacement: '{{model}}',
      flags: 'g',
      enabled: true,
      priority: 0,
      scope: 'display',
      role: 'both',
    },
  })
  const button = (name, root = page) => root.getByRole('button', { name, exact: true })
  const visible = async (name) => {
    await page.locator('#chat').getByText(`${name} 0`, { exact: true }).waitFor()
    await page.locator('#chat').getByText(`${name} 64`, { exact: true }).waitFor()
  }
  await page.goto(base)
  await button('加载更早的消息').click()
  await visible('first')
  await button('切换会话模型').click()
  await button('compatible/second').click()
  await visible('second')
  await button('切换会话模型').click()
  await button('跟随默认 · compatible/first').click()
  await visible('first')
  await button('连接与模型', page.locator('nav')).click()
  const panel = page.locator('#link')
  await button('second', panel).click()
  await button('设为默认模型', panel).click()
  await visible('second')
  const { chat: current } = await (await apiFetch(`${base}/api/resume`)).json()
  assert.equal(current.messages.at(-1).content, 'story 64')
  assert.equal(current.messages.at(-1).displayContent, 'second 64')
})
