import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { apiFetch, fixture } from './fixture.mjs'

test('A custom anonymous endpoint keeps headers private across model discovery, test, chat and address changes', async (t) => {
  const calls = []
  const api = createServer(async (req, res) => {
    const path = req.url.split('/')[1]
    let data = ''
    for await (const chunk of req) data += chunk
    const body = data ? JSON.parse(data) : null
    calls.push({ path, body, authorization: req.headers.authorization, token: req.headers['x-client-token'] })
    if (req.url.endsWith('/models')) return res.end(JSON.stringify({ data: [{ id: `fixture-${path}` }] }))
    const event = {
      id: 'chat',
      object: 'chat.completion.chunk',
      created: 1,
      model: body.model,
      choices: [{ index: 0, delta: { role: 'assistant', content: 'Test OK' }, finish_reason: 'stop' }],
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.end(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`)
  })
  api.listen(0, '127.0.0.1')
  await once(api, 'listening')
  t.after(() => {
    api.close()
    api.closeAllConnections()
  })
  const url = `http://127.0.0.1:${api.address().port}`
  const { page, base, post } = await fixture(t)
  const actor = await post('/characters', { name: 'Tester' })
  await post('/worlds/1/chats', { roster: { actors: [actor.id], muted: [] }, options: {} })
  const panel = page.locator('aside.left')
  const nav = () => page.locator('nav').getByRole('button', { name: '连接与模型' }).click()
  const click = (name) => panel.getByRole('button', { name, exact: true }).click()
  const field = (name) => panel.getByLabel(name, { exact: true })
  const header = JSON.stringify({ 'X-Client-Token': 'private-fixture' })
  const stored = async () => {
    const catalog = await (await apiFetch(`${base}/api/providers`)).json()
    assert.doesNotMatch(JSON.stringify(catalog), /private-fixture/)
    return catalog.endpoints[0]
  }
  const save = async (path) => {
    await click('保存并拉取模型')
    await click(`fixture-${path}`)
    await click('测试连接')
    await page.getByText('连接正常', { exact: true }).waitFor()
  }
  await page.goto(base)
  await nav()
  await click('新建连接')
  await field('连接名称').fill('Demo')
  await field('服务地址').fill(`${url}/A/v1`)
  await panel.getByRole('combobox', { name: '认证方式', exact: true }).selectOption('none')
  assert.equal(await field('API 密钥').isVisible(), false)
  await panel.getByText('自定义请求', { exact: true }).click()
  await field('支持推理强度参数').check()
  await field('请求头 JSON').fill(header)
  await field('附加请求字段 JSON').fill('{"min_p":0.33,"extras":{"enabled":true}}')
  await field('移除请求字段').fill('stream_options, top_p')
  await save('A')
  const saved = await stored()
  assert.equal(saved.auth, 'none')
  assert.equal(saved.reasoning, true)
  assert.deepEqual(saved.headerNames, ['X-Client-Token'])
  await click('用于本会话')
  await panel.getByText('本会话 · Demo · fixture-A').waitFor()
  await nav()
  await page.getByLabel('消息草稿').fill('Hello')
  await page.getByRole('button', { name: '发送', exact: true }).click()
  await page.locator('article[data-id] .prose').filter({ hasText: 'Test OK' }).waitFor()
  await nav()
  await click('编辑连接')
  await panel.getByText('自定义请求', { exact: true }).click()
  assert.equal(await field('请求头 JSON').inputValue(), '')
  assert.ok((await panel.innerText()).includes('X-Client-Token'))
  assert.doesNotMatch(await panel.innerText(), /private-fixture/)
  await field('请求头 JSON').fill('{"X-Client-Token":"unsaved"}')
  await field('服务地址').fill(`${url}/B/v1`)
  assert.equal(await field('请求头 JSON').inputValue(), '')
  await save('B')
  assert.deepEqual((await stored()).headerNames, [])
  const first = calls.filter((c) => c.path === 'A')
  const second = calls.filter((c) => c.path === 'B')
  assert.ok(first.some((c) => !c.body) && first.filter((c) => c.body).length >= 2)
  assert.ok(second.some((c) => !c.body) && second.some((c) => c.body))
  for (const call of calls) {
    assert.equal(call.authorization, undefined)
    assert.equal(call.token, call.path === 'A' ? 'private-fixture' : undefined)
    if (call.body && call.path === 'A') {
      assert.equal(call.body.min_p, 0.33)
      assert.equal(call.body.extras.enabled, true)
      assert.equal(call.body.stream_options, undefined)
      assert.equal(call.body.top_p, undefined)
    }
  }
})
