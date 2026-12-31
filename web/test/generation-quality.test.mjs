import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fixture } from './fixture.mjs'

test('Recent generations load on demand for only the selected model and never start a new generation', async (t) => {
  let calls = 0
  const { page, base, post } = await fixture(t, (req, res) => {
    if (req.url.endsWith('/models')) return res.end(JSON.stringify({ data: [{ id: 'demo' }, { id: 'other' }] }))
    calls++
    const part = { choices: [{ index: 0, delta: { content: 'Partial' }, finish_reason: 'length' }] }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.end(`data: ${JSON.stringify(part)}\n\ndata: [DONE]\n\n`)
  })
  await post('/app-settings', { model: 'compatible/demo' }, 'PATCH')
  await post('/worlds/1/chats', { roster: { actors: [], muted: [] }, options: {} })
  const queries = []
  page.on('request', (req) => {
    const url = new URL(req.url())
    if (url.pathname === '/api/providers/quality') queries.push(url.searchParams.get('model'))
  })
  await page.goto(base)
  await page.locator('.draft').fill('hello')
  await page.getByRole('button', { name: '发送', exact: true }).click()
  await page.locator('article[data-id] .prose').filter({ hasText: 'Partial' }).waitFor()
  await page.locator('nav').getByRole('button', { name: '连接与模型' }).click()
  const panel = page.locator('aside.left')
  const show = panel.getByText('近期生成', { exact: true })
  await show.waitFor()
  assert.deepEqual(queries, [])
  await show.click()
  await panel.getByText('1/1 · 100%', { exact: true }).waitFor()
  await panel.getByRole('button', { name: 'other', exact: true }).click()
  await show.click()
  await panel.getByText('当前连接与模型暂无生成记录。').waitFor()
  assert.deepEqual(queries, ['compatible/demo', 'compatible/other'])
  assert.equal(calls, 1)
})
