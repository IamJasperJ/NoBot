import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fixture } from './fixture.mjs'

test('A second tab can select another chat while the first generates, then revalidate its own page', {
  timeout: 45000,
}, async (t) => {
  const response = Promise.withResolvers()
  let calls = 0
  const { page, base, post } = await fixture(t, (request, stream) => {
    request.resume()
    calls++
    response.resolve(stream)
  })
  const other = await page.context().newPage()
  const actor = await post('/characters', { name: 'Guest' })
  const create = (title, mes) =>
    post('/worlds/1/chats', {
      roster: { actors: [actor.id], muted: [] },
      options: { title, model: 'compatible/test' },
      history: JSON.stringify({ name: 'Guest', is_user: false, mes }),
    })
  const b = await create('Beach', 'On the beach')
  const a = await create('Forest', 'In the forest')
  for (const tab of [page, other]) {
    await tab.setViewportSize({ width: 1440, height: 850 })
    await tab.goto(base)
    await tab.locator('#chat .prose').filter({ hasText: 'In the forest' }).waitFor()
  }
  const open = (tab, name) =>
    tab
      .locator('.rail-left')
      .getByRole('button', { name: `打开会话 · ${name}`, exact: true })
      .click()
  const text = (tab) => tab.locator('#chat article[data-id] .prose').allTextContents()
  await page.getByLabel('消息草稿').fill('Walk')
  await page.getByRole('button', { name: '发送', exact: true }).click()
  const stream = await response.promise
  await open(other, 'Beach')
  await other.locator('#chat .prose').filter({ hasText: 'On the beach' }).waitFor()
  const chunk = {
    choices: [{ index: 0, delta: { role: 'assistant', content: 'Under a tree' }, finish_reason: 'stop' }],
  }
  stream
    .writeHead(200, { 'content-type': 'text/event-stream' })
    .end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`)
  await page.locator('#chat article[data-id] .prose').filter({ hasText: 'Under a tree' }).waitFor()
  assert.deepEqual(await text(page), ['In the forest', 'Walk', 'Under a tree'])
  assert.deepEqual(await text(other), ['On the beach'])
  const resume = () => post('/resume', undefined, 'GET')
  assert.equal((await resume()).chat.cursor.id, b.id)
  const revisit = async (tab) => {
    const check = tab.waitForResponse((r) => r.url().endsWith('/api/resume') && r.request().headers()['if-none-match'])
    await tab.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
    return (await check).status()
  }
  await page.getByLabel('消息草稿').fill('Unsent in forest')
  assert.equal(await revisit(page), 304)
  const path = `/worlds/1/chats/${a.id}`
  const { cursor } = await post(path, undefined, 'GET')
  await post(`${path}/messages`, { revision: cursor.revision, line: { kind: 'player', text: 'Changed elsewhere' } })
  assert.equal(await revisit(page), 200)
  await page.locator('#chat .prose').filter({ hasText: 'Changed elsewhere' }).waitFor()
  assert.equal(await page.getByLabel('消息草稿').inputValue(), 'Unsent in forest')
  assert.deepEqual(await text(other), ['On the beach'])
  assert.equal((await resume()).chat.cursor.id, b.id)
  await open(page, 'Beach')
  await page.locator('#chat .prose').filter({ hasText: 'On the beach' }).waitFor()
  assert.equal(calls, 1)
})

test('A foreground refresh revalidates both display state and write state without losing the draft', async (t) => {
  const { page, post, base } = await fixture(t)
  const actor = await post('/characters', { name: 'Guide', greeting: 'Before' })
  const chat = await post('/worlds/1/chats', { roster: { actors: [actor.id], muted: [] }, options: {} })
  const path = `/worlds/1/chats/${chat.id}`
  await page.goto(base)
  await page.locator('#chat .prose').filter({ hasText: 'Before' }).waitFor()
  const composer = page.getByLabel('消息草稿')
  await composer.fill('keep')
  async function sync() {
    const pending = page.waitForResponse(
      (r) => r.url().endsWith('/api/resume') && r.request().headers()['if-none-match'],
    )
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
    return pending
  }
  assert.equal((await sync()).status(), 304)
  await post(`${path}/messages/${chat.leaf}`, { starred: true }, 'PATCH')
  const after = await sync()
  assert.equal(after.status(), 200)
  const { chat: updated } = await after.json()
  assert.equal(updated.cursor.revision, chat.revision)
  assert.equal(updated.messages[0].starred, true)
  assert.equal(await composer.inputValue(), 'keep')
})
