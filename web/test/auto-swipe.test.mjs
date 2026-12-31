import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fixture } from './fixture.mjs'

test('Only a local completed turn may auto-swipe, preserving branches and obeying the request limit, errors and stop', async (t) => {
  const steps = ['A', 'B', 'Stop stop', 'C', 'D', 503, 'E', 'pending']
  const requests = []
  const pending = Promise.withResolvers()
  const { page, post, base } = await fixture(t, async (req, res) => {
    let data = ''
    for await (const chunk of req) data += chunk
    const answer = steps[requests.length]
    requests.push(JSON.parse(data))
    if (answer === 'pending') return pending.resolve()
    if (typeof answer !== 'string') return res.writeHead(503).end()
    const choices = [{ index: 0, delta: { role: 'assistant', content: answer }, finish_reason: 'stop' }]
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(`data: ${JSON.stringify({ model: 'test', choices })}\n\ndata: [DONE]\n\n`)
  })
  const actor = await post('/characters', { name: 'Kai' })
  const { id } = await post('/worlds/1/chats', {
    roster: { actors: [actor.id], muted: [] },
    options: { model: 'compatible/test' },
  })
  const path = `/worlds/1/chats/${id}`
  const get = (url) => post(url, undefined, 'GET')
  const button = (name) => page.getByRole('button', { name, exact: true })
  const send = async (text) => {
    await page.locator('textarea.draft').fill(text)
    await button('发送').click()
  }
  const saved = async (text) => {
    await page.locator('#chat .prose').getByText(text, { exact: true }).first().waitFor()
    await button('让角色接话').waitFor()
    const chat = await get(path)
    assert.equal(chat.messages.at(-1).content, text)
    const list = await get(`${path}/messages/${chat.cursor.leaf}/alternatives`)
    return list.map((row) => row.preview)
  }
  await page.goto(base)
  await send('One')
  assert.deepEqual(await saved('A'), ['A'])
  const settings = page.locator('nav').getByRole('button', { name: '生成设置' })
  await settings.click()
  await page.getByText('自动切换备选', { exact: true }).click()
  const toggle = page.getByLabel('启用自动切换备选')
  assert.equal(await toggle.isChecked(), false)
  await page.getByLabel('最短回复字数').fill('2')
  await page.getByLabel('黑名单词语').fill('stop')
  await page.getByLabel('每轮最多追加次数').fill('2')
  await toggle.check()
  await settings.click()
  await send('Two')
  assert.deepEqual(await saved('C'), ['B', 'Stop stop', 'C'])
  assert.equal(requests.length, 4)
  assert.equal(requests[3].messages.filter((m) => m.content === 'Two').length, 1)
  await page.reload()
  await page.locator('textarea.draft').waitFor()
  assert.equal(requests.length, 4)
  await send('Three')
  await button('重试生成').waitFor()
  assert.deepEqual(await saved('D'), ['D'])
  assert.equal(requests.length, 6)
  await send('Four')
  await Promise.race([pending.promise, page.waitForTimeout(8000)])
  assert.equal(requests.length, 8)
  await button('停止').click()
  assert.deepEqual(await saved('E'), ['E'])
  assert.equal(requests.length, 8)
})
