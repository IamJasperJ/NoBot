import assert from 'node:assert/strict'
import { test } from 'node:test'
import { apiFetch, fixture } from './fixture.mjs'

test('Prompt inspection reads saved requests on demand with optional original text and branch comparison', async (t) => {
  let calls = 0
  const { base, page, post } = await fixture(t, async (req, res) => {
    for await (const _ of req) {
    }
    calls++
    const chunk = {
      id: 'report',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'demo',
      usage: {
        prompt_tokens: 1000,
        prompt_tokens_details: { cached_tokens: 900, cache_write_tokens: 20 },
        completion_tokens: 20,
        completion_tokens_details: { reasoning_tokens: 5 },
      },
      choices: [{ index: 0, delta: { role: 'assistant', content: `Delivered ${calls}` }, finish_reason: 'stop' }],
    }
    res
      .writeHead(200, { 'Content-Type': 'text/event-stream' })
      .end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`)
  })
  const actor = await post('/characters', {
    name: 'Alice',
    characterBook: { entries: [{ name: 'Port', content: 'Moonlight', keys: ['ship'] }] },
  })
  const profile = await post('/prompt-presets/import', { source: { main_prompt: 'Act as {{char}}' } })
  await post(
    `/prompt-presets/${profile.id}`,
    { revision: profile.revision, preset: { ...profile.preset, keepPrompt: true } },
    'PUT',
  )
  const chat = await post('/worlds/1/chats', {
    roster: { actors: [actor.id], muted: [] },
    options: { model: 'compatible/demo', promptPreset: profile.id },
  })
  const callsToReports = []
  page.on('request', (r) => {
    if (r.url().includes('/prompts')) callsToReports.push(r.url())
  })
  await page.goto(base)
  const button = (name, scope = page) => scope.getByRole('button', { name, exact: true })
  const draft = page.getByLabel('消息草稿')
  await draft.fill('ship at sea')
  await button('写作工具').click()
  await button('预览提示词').click()
  const peek = page.getByRole('dialog', { name: '预览提示词' })
  await peek.locator('summary').filter({ hasText: '提示块用量' }).click()
  await peek.locator('.prompt-stat').filter({ hasText: 'main' }).first().waitFor()
  await peek.locator('summary').filter({ hasText: '世界书命中' }).click()
  await peek.getByText('Port', { exact: true }).waitFor()
  await button('关闭', peek).click()
  assert.equal(calls, 0)
  for (const [index, text] of ['ship at sea', 'shoreline'].entries()) {
    await draft.fill(text)
    await button('发送').click()
    await page
      .locator('article[data-id] .prose')
      .getByText(`Delivered ${index + 1}`)
      .waitFor()
  }
  assert.deepEqual(callsToReports, [])
  const last = page.locator('article[data-id]').filter({ hasText: 'Delivered 2' })
  assert.equal(await last.locator('.message-usage').getAttribute('title'), '总输入 1000 · 总输出 20')
  await button('消息操作', last).click()
  await button('查看生成详情').click()
  const sheet = page.getByRole('dialog', { name: '查看生成详情' })
  await sheet.getByRole('combobox', { name: /请求轮次/ }).waitFor()
  assert.equal(callsToReports.length, 1)
  const details = await sheet.innerText()
  assert.match(details, /总输入 1000 · 新增输入 80 · 缓存读取 900 · 缓存写入 20 · 缓存命中率 90% · 预估偏差/)
  assert.match(details, /总输出 20 · 推理 Token 5 · 推理占比 25% · 非推理输出 15/)
  assert.match(details, /准备请求 \d+ ms \(其中世界书 \d+ ms\) · 等待首段 \d+ ms · 接收余下内容 \d+ ms/)
  const raw = sheet.locator('summary').filter({ hasText: '已留存的提示词' })
  await raw.click()
  const json = await sheet.locator('pre').textContent()
  assert.match(json, /shoreline/)
  assert.doesNotMatch(json, /apiKey|authorization|local-web-test/i)
  await raw.click()
  await sheet.getByLabel('与上一回复对照').check()
  await sheet.getByText('上一回复 → 当前回复').waitFor()
  await sheet.getByText('相同前缀消息数', { exact: false }).waitFor()
  assert.match(await sheet.innerText(), /首处差异 #\d+/)
  assert.equal(calls, 2)
  assert.equal(callsToReports.length, 2)
  const before = await (await apiFetch(callsToReports[1])).json()
  assert.ok(before[0].prefixComparison)
  assert.doesNotMatch(JSON.stringify(before), /_prefix/)
  assert.match(JSON.stringify(before[0].prompt), /ship at sea/)
  assert.doesNotMatch(JSON.stringify(before[0].prompt), /shoreline/)
  assert.ok(callsToReports[1].includes(`/chats/${chat.id}/messages/`))
})
