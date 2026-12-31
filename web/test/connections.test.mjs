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

test('Connection timeouts show defaults, validate seconds and clear individual overrides', async (t) => {
  const { page, post, base, modelURL } = await fixture(t, (_req, res) =>
    res.end(JSON.stringify({ data: [{ id: 'route' }] })),
  )
  const ep = await post('/endpoints', { name: 'Slow gateway', baseUrl: modelURL, auth: 'none' })
  await post('/app-settings', { model: `${ep.id}/route` }, 'PATCH')
  const panel = page.locator('aside.left')
  const button = (name) => panel.getByRole('button', { name, exact: true })
  const field = (name) => panel.getByRole('spinbutton', { name, exact: true })
  const first = field('流式 · 等待首次输出')
  const idle = field('流式 · 两次输出的最长间隔')
  const buffered = field('非流式 · 等待完整回复')
  async function edit() {
    await button('编辑连接').click()
    await panel.getByText('生成超时（秒）', { exact: true }).click()
  }
  async function save() {
    await button('保存并拉取模型').click()
    await button('route').waitFor()
    const { endpoints } = await (await apiFetch(`${base}/api/providers`)).json()
    return endpoints[0].timeouts
  }
  await page.goto(base)
  await page.locator('nav').getByRole('button', { name: '连接与模型' }).click()
  await edit()
  assert.equal(await first.getAttribute('placeholder'), '120')
  assert.equal(await idle.getAttribute('placeholder'), '60')
  assert.equal(await buffered.getAttribute('placeholder'), '300')
  for (const value of ['0', '1.5', '3601']) {
    await first.fill(value)
    assert.equal(await first.evaluate((input) => input.validity.valid), false)
  }
  await first.fill('180')
  await buffered.fill('600')
  assert.deepEqual(await save(), { first: 180, buffered: 600 })
  await edit()
  assert.equal(await first.inputValue(), '180')
  assert.equal(await idle.inputValue(), '')
  assert.equal(await buffered.inputValue(), '600')
  await first.clear()
  assert.deepEqual(await save(), { buffered: 600 })
  await edit()
  await buffered.clear()
  assert.equal(await save(), undefined)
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

test('A custom routing alias keeps model-specific compatibility, shows adjustments and never modifies the preset', async (t) => {
  const calls = []
  const { page, post, base, modelURL } = await fixture(t, async (req, res) => {
    if (req.url.endsWith('/models'))
      return res.end(JSON.stringify({ data: [{ id: 'custom' }, { id: 'claude-sonnet-5-6' }] }))
    let body = ''
    for await (const part of req.setEncoding('utf8')) body += part
    calls.push(JSON.parse(body))
    const chunk = {
      id: 'chat',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'custom',
      choices: [{ index: 0, delta: { role: 'assistant', content: 'Delivered' }, finish_reason: 'stop' }],
    }
    res
      .writeHead(200, { 'content-type': 'text/event-stream' })
      .end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`)
  })
  const ep = await post('/endpoints', { name: 'Local gateway', baseUrl: modelURL, auth: 'none' })
  const { id } = await post('/prompt-presets/import', {
    source: {
      name: 'Story',
      main_prompt: 'Story',
      temperature: 1.3,
      top_p: 1,
      reasoning_effort: 'medium',
      assistant_prefill: 'Standalone',
      prompts: [{ identifier: 'ending', role: 'assistant', content: 'Begin' }],
      prompt_order: [{ order: [{ identifier: 'chatHistory' }, { identifier: 'ending' }] }],
    },
  })
  await post('/app-settings', { model: `${ep.id}/custom` }, 'PATCH')
  const chat = await post('/worlds/1/chats', { roster: { actors: [], muted: [] }, options: { promptPreset: id } })
  const panel = page.locator('aside.left')
  const button = (name, scope = page) => scope.getByRole('button', { name, exact: true })
  const field = (name) => panel.getByRole('combobox', { name, exact: true })
  async function open() {
    await button('连接与模型', page.locator('nav')).click()
    await button('custom', panel).waitFor()
    await panel.getByText('当前模型设置', { exact: true }).click()
    await panel.getByText('请求兼容性', { exact: true }).click()
  }
  await page.setViewportSize({ width: 375, height: 812 })
  await page.goto(base)
  await open()
  await field('末条助手消息').selectOption('user')
  await field('采样兼容性').selectOption('omit')
  await field('支持的推理档位').selectOption('custom')
  await panel.getByRole('checkbox', { name: 'low', exact: true }).check()
  await panel.getByRole('checkbox', { name: 'high', exact: true }).check()
  assert.ok(await panel.locator('.model-limits').evaluate((el) => el.scrollWidth <= el.clientWidth + 1))
  await button('保存模型设置', panel).click()
  await page.getByText('模型设置已保存', { exact: true }).waitFor()
  await page.reload()
  await open()
  assert.equal(await field('末条助手消息').inputValue(), 'user')
  assert.equal(await field('采样兼容性').inputValue(), 'omit')
  assert.ok(await panel.getByRole('checkbox', { name: 'high', exact: true }).isChecked())
  await button('关闭面板').click()
  await page.locator('textarea.draft').fill('Hello')
  await button('写作工具').click()
  await button('预览提示词').click()
  const sheet = page.getByRole('dialog', { name: '预览提示词' })
  await sheet.getByText('请求兼容性调整', { exact: true }).waitFor()
  assert.match(await sheet.innerText(), /assistant → user/)
  assert.match(await sheet.innerText(), /reasoning_effort · medium → low/)
  await sheet.getByText('请求 JSON', { exact: true }).click()
  const expected = JSON.parse(await sheet.locator('pre').textContent())
  assert.equal(expected.messages.at(-1).role, 'user')
  assert.equal(expected.messages.at(-1).content, 'Begin')
  assert.equal(expected.temperature, undefined)
  assert.equal(expected.top_p, undefined)
  assert.equal(calls.length, 0)
  await button('关闭').click()
  await button('发送').click()
  await page.locator('article[data-id] .prose').getByText('Delivered').waitFor()
  assert.deepEqual(calls, [expected])
  const saved = await (await apiFetch(`${base}/api/prompt-presets/${id}`)).json()
  assert.equal(saved.preset.completion.prefill, 'Standalone')
  assert.equal(saved.preset.completion.prefillScope, 'anthropic')
  assert.equal(saved.preset.generation.temperature, 1.3)
  const { messages } = await (await apiFetch(`${base}/api/worlds/1/chats/${chat.id}`)).json()
  assert.deepEqual(
    messages.map((row) => row.content),
    ['Hello', 'Delivered'],
  )
})

test('Preset checks are offline and a manual probe displays reasoning-only failures without sending private text', async (t) => {
  const calls = []
  const { page, post, base, modelURL } = await fixture(t, async (req, res) => {
    if (req.url.endsWith('/models')) return res.end(JSON.stringify({ data: [{ id: 'route' }] }))
    let body = ''
    for await (const chunk of req.setEncoding('utf8')) body += chunk
    calls.push(JSON.parse(body))
    const delta = {
      role: 'assistant',
      ...(calls.length === 1 ? { reasoning_content: 'never display' } : { content: 'OK' }),
    }
    res
      .writeHead(200, { 'Content-Type': 'text/event-stream' })
      .end(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`)
  })
  const listing = Promise.withResolvers()
  await page.route(
    '**/api/providers/*/models',
    async (route) => {
      await listing.promise
      await route.fallback()
    },
    { times: 1 },
  )
  const endpoint = await post('/endpoints', {
    name: 'My server',
    baseUrl: modelURL,
    auth: 'none',
    protocol: 'openrouter',
  })
  const { id } = await post('/prompt-presets/import', {
    source: {
      main_prompt: 'private setup',
      prompts: [{ identifier: 'ending', role: 'assistant', content: 'private opening' }],
      prompt_order: [{ order: [{ identifier: 'chatHistory' }, { identifier: 'ending' }] }],
      reasoning_effort: 'high',
    },
  })
  const model = `${endpoint.id}/route`
  const chat = await post('/worlds/1/chats', {
    roster: { actors: [], muted: [] },
    options: { model, promptPreset: id },
  })
  await page.setViewportSize({ width: 375, height: 812 })
  await page.goto(base)
  const panel = page.locator('aside.left')
  const click = (name, scope = panel) => scope.getByRole('button', { name, exact: true }).click()
  const select = (name) => panel.getByRole('combobox', { name, exact: true })
  await click('连接与模型', page.locator('nav'))
  await panel.getByText('当前模型设置', { exact: true }).click()
  listing.resolve()
  await panel.getByText('请求兼容性', { exact: true }).click()
  await select('模型请求协议').selectOption('deepseek')
  await select('回复长度字段').selectOption('max_tokens')
  await select('输入能力').selectOption('text')
  await click('保存模型设置')
  await page.getByText('模型设置已保存', { exact: true }).waitFor()
  await click('检查预设')
  await panel.getByText('静态检查完成，未请求模型', { exact: true }).waitFor()
  assert.equal(calls.length, 0)
  const results = panel.locator('.connection-probe')
  assert.match(await results.innerText(), /prefix=true/)
  await click('验证生成')
  await results.getByText(/REASONING_ONLY_REPLY/).waitFor()
  assert.doesNotMatch(await results.innerText(), /never display|private opening/)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].messages.at(-1).prefix, true)
  assert.equal(calls[0].thinking.type, 'enabled')
  assert.doesNotMatch(JSON.stringify(calls), /private opening|private setup/)
  await click('验证生成')
  await results.getByText('模型已返回正文', { exact: true }).waitFor()
  assert.equal(calls.length, 2)
  assert.ok(await results.evaluate((e) => e.scrollWidth <= e.clientWidth + 1))
  const saved = await (await apiFetch(`${base}/api/worlds/1/chats/${chat.id}`)).json()
  assert.deepEqual(saved.messages, [])
})
