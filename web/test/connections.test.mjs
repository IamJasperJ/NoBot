import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { answer } from './confirmation.mjs'
import { apiFetch, fixture } from './fixture.mjs'

test('Removing a provider key clears discovery and disables the connection after reload', async (t) => {
  const requests = []
  const { page, base, post } = await fixture(t, (req, res) => {
    requests.push(req.headers.authorization)
    res.end(JSON.stringify({ data: [{ id: 'demo' }] }))
  })
  await post('/app-settings', { model: 'compatible/demo' }, 'PATCH')
  const panel = page.locator('aside.left')
  const button = (name) => panel.getByRole('button', { name, exact: true })
  const open = () => page.locator('nav').getByRole('button', { name: '连接与模型' }).click()
  await page.goto(base)
  await open()
  await button('demo').waitFor()
  await button('移除密钥').click()
  await answer(page, '移除密钥 · OpenAI Compatible', '移除密钥')
  await button('demo').waitFor({ state: 'detached' })
  assert.ok(await button('测试连接').isDisabled())
  await page.reload()
  await open()
  await button('设置密钥').waitFor()
  assert.ok(await button('拉取模型').isDisabled())
  assert.equal(await button('移除密钥').count(), 0)
  assert.deepEqual(requests, ['Bearer local-web-test'])
})

test('Named API profiles discover their own models, retain bindings and send to the chosen server', async (t) => {
  const calls = []
  const backend = createServer(async (req, res) => {
    const path = req.url.split('/')[1]
    if (req.url.endsWith('/models')) {
      calls.push([req.url, req.headers.authorization])
      if (path === 'manual') return res.writeHead(404).end('not supported')
      return res.end(
        JSON.stringify({
          data: [{ id: 'vendor/first' }, null, { id: 2 }, { id: 'vendor/second' }, { id: 'vendor/first' }],
        }),
      )
    }
    let body = ''
    for await (const part of req) body += part
    const { model, max_tokens: limit } = JSON.parse(body)
    calls.push([req.url, req.headers.authorization, model, limit])
    const payload = {
      id: 'test',
      object: 'chat.completion.chunk',
      created: 1,
      model,
      choices: [{ index: 0, delta: { role: 'assistant', content: `reply-${path}` }, finish_reason: 'stop' }],
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.end(`data: ${JSON.stringify(payload)}\n\ndata: [DONE]\n\n`)
  })
  t.after(() => {
    backend.close()
    backend.closeAllConnections()
  })
  backend.listen(0, '127.0.0.1')
  await once(backend, 'listening')
  const origin = `http://127.0.0.1:${backend.address().port}`
  const { post, page, base } = await fixture(t)
  const get = async (path) => (await apiFetch(`${base}/api${path}`)).json()
  const actor = await post('/characters', { name: 'Actor' })
  const chat = await post('/worlds/1/chats', { roster: { actors: [actor.id], muted: [] }, options: {} })
  const panel = page.locator('aside.left')
  const nav = () => page.locator('nav').getByRole('button', { name: '连接与模型' }).click()
  const click = (name) => panel.getByRole('button', { name, exact: true }).click()
  const key = () => panel.getByLabel('API 密钥', { exact: true })
  await page.goto(base)
  await nav()
  async function add(name) {
    await click('新建连接')
    await panel.getByLabel('服务地址').fill(`${origin}/${name}/v1/chat/completions`)
    await key().fill(`sk-secret-${name}`)
    await panel.getByLabel('连接名称').fill(name)
    await panel.getByText('连接默认值', { exact: true }).click()
    await panel.getByLabel('上下文长度').fill('2048')
    await panel.getByLabel('最大回复').fill('512')
    await click('保存并拉取模型')
    if (name !== 'manual') await click('vendor/second')
  }
  await add('A')
  await click('设为默认模型')
  await panel.getByText('默认模型 · A · vendor/second').waitFor()
  await click('删除连接')
  const confirmation = await answer(page, '删除连接 · A', '删除连接')
  assert.doesNotMatch(confirmation, /sk-secret/)
  await page.getByRole('alert').filter({ hasText: '该连接仍被默认模型或会话使用' }).waitFor()
  assert.equal((await get('/providers')).endpoints[0].name, 'A')
  await add('B')
  await click('测试连接')
  await page.getByText('连接正常', { exact: true }).waitFor()
  await click('用于本会话')
  await panel.getByText('本会话 · B · vendor/second').waitFor()
  await click('编辑连接')
  assert.equal(await key().inputValue(), '')
  await panel.getByLabel('连接名称').fill('renamed')
  await click('保存并拉取模型')
  await panel.getByText('本会话 · renamed · vendor/second').waitFor()
  const catalog = await get('/providers')
  assert.equal(catalog.endpoints.length, 2)
  assert.doesNotMatch(JSON.stringify(catalog), /sk-secret/)
  const active = catalog.endpoints.find((p) => p.name === 'renamed')
  const target = `/worlds/1/chats/${chat.id}`
  assert.equal((await get(target)).options.model, `${active.id}/vendor/second`)
  await page.reload()
  await page.locator('.draft').fill('test')
  await page.getByRole('button', { name: '发送', exact: true }).click()
  await page.locator('article[data-id] .prose').filter({ hasText: 'reply-B' }).waitFor()
  await nav()
  await click('跟随默认')
  await panel.getByText('本会话 · 跟随默认').waitFor()
  await page.locator('.draft').fill('next')
  await page.getByRole('button', { name: '发送', exact: true }).click()
  await page.locator('article[data-id] .prose').filter({ hasText: 'reply-A' }).waitFor()
  assert.deepEqual(
    calls.filter((c) => c[0].endsWith('/completions')),
    [
      ['/B/v1/chat/completions', 'Bearer sk-secret-B', 'vendor/second', 128],
      ['/B/v1/chat/completions', 'Bearer sk-secret-B', 'vendor/second', 512],
      ['/A/v1/chat/completions', 'Bearer sk-secret-A', 'vendor/second', 512],
    ],
  )
  assert.ok(calls.some(([u, k]) => u === '/A/v1/models' && k === 'Bearer sk-secret-A'))
  assert.ok(calls.some(([u, k]) => u === '/B/v1/models' && k === 'Bearer sk-secret-B'))
  await nav()
  await add('manual')
  await panel.getByRole('alert').waitFor()
  await panel.getByPlaceholder('模型名称').fill('local/private')
  await click('用于本会话')
  await panel.getByText('本会话 · manual · local/private').waitFor()
  await click('编辑连接')
  await panel.getByLabel('服务地址').fill(`${origin}/D/v1`)
  assert.equal(await panel.getByText('保存并拉取模型').isDisabled(), true)
  await key().fill('sk-secret-D')
  await click('保存并拉取模型')
  await panel.getByRole('button', { name: 'vendor/first', exact: true }).waitFor()
  assert.equal(await panel.getByPlaceholder('模型名称').inputValue(), '')
  assert.doesNotMatch(await page.evaluate(() => JSON.stringify({ localStorage, sessionStorage })), /sk-secret/)
})

test('An alias without declared limits follows its preset until a model override is saved or cleared', async (t) => {
  const { page, post, base, modelURL } = await fixture(t, (_req, res) =>
    res.end(JSON.stringify({ data: [{ id: 'route' }, { id: 'other', context_length: 32000 }] })),
  )
  const ep = await post('/endpoints', { name: 'Custom', baseUrl: modelURL, auth: 'none' })
  const { id } = await post('/prompt-presets/import', {
    source: { name: 'Dynamic', openai_max_context: 200000, openai_max_tokens: 30000, main_prompt: 'Test' },
  })
  await post('/app-settings', { model: `${ep.id}/route` }, 'PATCH')
  await post('/worlds/1/chats', { roster: { actors: [], muted: [] }, options: { promptPreset: id } })
  await page.goto(base)
  const panel = page.locator('aside.left')
  const nav = (name) => page.locator('nav').getByRole('button', { name, exact: true }).click()
  const open = async () => {
    await nav('连接与模型')
    await panel.getByRole('button', { name: 'route', exact: true }).waitFor()
    await panel.getByText('当前模型设置', { exact: true }).click()
    await panel.getByLabel('上下文上限', { exact: true }).waitFor()
  }
  const get = async (model) => (await apiFetch(`${base}/api/providers/capabilities?model=${ep.id}/${model}`)).json()
  await nav('生成设置')
  await panel.getByText(/有效窗口 200000 · 预留回复 30000/).waitFor()
  await open()
  await panel.getByLabel('上下文上限', { exact: true }).fill('96000')
  await panel.getByLabel('回复上限', { exact: true }).fill('9000')
  await panel.getByLabel('本地分词器').selectOption('o200k_base')
  await panel.getByRole('button', { name: '保存模型设置' }).click()
  await page.getByText('模型设置已保存', { exact: true }).waitFor()
  assert.partialDeepStrictEqual(await get('route'), { contextWindow: 96000, maxTokens: 9000, encoding: 'o200k_base' })
  assert.equal((await get('other')).contextWindow, 32000)
  await nav('生成设置')
  await panel.getByText(/有效窗口 96000 · 预留回复 9000/).waitFor()
  await open()
  await panel.getByRole('button', { name: '清除单独设置' }).click()
  await panel.getByRole('button', { name: '清除单独设置' }).waitFor({ state: 'detached' })
  assert.equal((await get('route')).windowSource, 'connection')
  await nav('生成设置')
  await panel.getByText(/有效窗口 200000 · 预留回复 30000/).waitFor()
})
