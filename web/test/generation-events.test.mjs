import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fixture } from './fixture.mjs'

async function setup(t, model, history) {
  const { page, base, post } = await fixture(t, model)
  const script = `
 window.observed=[]
 const loaded=document.body.appendChild(document.createElement('output'))
 loaded.id='loaded'
 eventOn('nobot.navigation',({kind})=>{if(kind!=='branch')return;observed.push(kind);loaded.dataset.event='navigation-'+observed.length})
 for (const name of ['GENERATION_STARTED','GENERATION_FAILED','GENERATION_STOPPED','STREAM_TOKEN_RECEIVED','GENERATION_ENDED','MESSAGE_SENT','MESSAGE_RECEIVED','MESSAGE_SWIPED','MESSAGE_DELETED','MORE_MESSAGES_LOADED']){
  eventOn(tavern_events[name],(...args)=>{
    observed.push([name,...args])
    loaded.dataset.event=name
    if(name==='GENERATION_ENDED')loaded.dataset.count=String(Number(loaded.dataset.count||0)+1)
  })
 }`
  const preset = await post('/prompt-presets/import', {
    source: {
      name: 'Observed',
      main_prompt: 'Main',
      extensions: { tavern_helper: { scripts: [{ type: 'script', enabled: true, name: 'Events', content: script }] } },
    },
  })
  const actor = await post('/characters', { name: 'Guide', greeting: 'Welcome' })
  await post('/worlds/1/chats', {
    roster: { actors: [actor.id], muted: [] },
    options: { model: 'compatible/test', promptPreset: preset.id },
    history,
  })
  const button = (name) => page.getByRole('button', { name, exact: true })
  await page.goto(base)
  await button('插件').click()
  await page.getByRole('checkbox', { name: '原生预设脚本' }).click()
  const frame = page.frameLocator('iframe[title="NoBot Scripts"]')
  await frame.locator('#loaded').waitFor({ state: 'attached' })
  await button('插件').click()
  const read = async (count) => {
    if (count) await frame.locator(`#loaded[data-count="${count}"]`).waitFor({ state: 'attached' })
    return frame.locator('#loaded').evaluate(() => window.observed)
  }
  const waitFor = (event) => frame.locator(`#loaded[data-event="${event}"]`).waitFor({ state: 'attached' })
  return { page, button, read, waitFor, post }
}
test('Draft previews never announce a live turn; stream events are coalesced and end at the committed floor', async (t) => {
  const { page, button, read } = await setup(t, (_, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    for (let i = 0; i < 32; i++) {
      const chunk = {
        choices: [{ index: 0, delta: { role: 'assistant', content: 'x' }, finish_reason: i === 31 ? 'stop' : null }],
      }
      res.write(`data: ${JSON.stringify(chunk)}\n\n`)
    }
    res.end('data: [DONE]\n\n')
  })
  await page.locator('textarea.draft').fill('Private draft')
  await button('写作工具').click()
  const preview = page.waitForResponse('**/prompt-preview')
  await button('预览提示词').click()
  await preview
  await button('关闭').click()
  assert.deepEqual(await read(), [])
  await button('发送').click()
  const events = await read(1)
  const tokens = events.filter(([event]) => event === 'STREAM_TOKEN_RECEIVED')
  assert.equal(tokens.at(-1)?.[1], 'x'.repeat(32))
  assert.ok(tokens.length < 32)
  const turns = events.filter(([event]) => event !== 'STREAM_TOKEN_RECEIVED')
  assert.deepEqual(
    turns.map(([event]) => event),
    ['GENERATION_STARTED', 'MESSAGE_SENT', 'MESSAGE_RECEIVED', 'GENERATION_ENDED'],
  )
  assert.equal(turns[0][1], 'normal')
  assert.equal(turns[0][3], false)
  assert.deepEqual(turns.slice(1), [
    ['MESSAGE_SENT', 1],
    ['MESSAGE_RECEIVED', 2, 'normal'],
    ['GENERATION_ENDED', 3],
  ])
  assert.doesNotMatch(JSON.stringify(events), /Private draft/)
})
test('Cancellation and failure each terminate exactly once, with no user text, model error body or failed draft', async (t) => {
  let calls = 0
  const started = Promise.withResolvers()
  const { page, button, read } = await setup(t, (_, res) => {
    if (!calls++) {
      started.resolve()
      return
    }
    res.writeHead(400, { 'Content-Type': 'application/json' }).end('{"error":{"message":"private server detail"}}')
  })
  await page.locator('textarea.draft').fill('Private draft')
  await button('发送').click()
  await started.promise
  await button('停止').click()
  const stop = await read(1)
  assert.deepEqual(stop.slice(-2), [['GENERATION_STOPPED'], ['GENERATION_ENDED', 1]])
  await button('发送').click()
  const results = await read(2)
  assert.equal(results.filter(([event]) => event === 'GENERATION_STARTED').length, 2)
  assert.equal(results.at(-2)[0], 'GENERATION_FAILED')
  assert.deepEqual(results.at(-1), ['GENERATION_ENDED', 1])
  assert.doesNotMatch(JSON.stringify(results), /private server detail|Private draft|MESSAGE_RECEIVED/i)
})
test('Loading history, selecting a swipe and deleting a row emit their own events once', async (t) => {
  const history = Array.from({ length: 68 }, (_, i) =>
    JSON.stringify({
      name: 'Guide',
      is_user: false,
      mes: `Line ${i}`,
      ...(i === 67 && { swipes: ['Alternative', 'Line 67'], swipe_id: 1 }),
    }),
  ).join('\n')
  const { page, button, read, waitFor } = await setup(t, undefined, history)
  await button('加载更早的消息').click()
  await waitFor('MORE_MESSAGES_LOADED')
  await button('上一版').click()
  await waitFor('MESSAGE_SWIPED')
  const line = page.locator('article[data-id]').filter({ has: page.getByText('Line 66', { exact: true }) })
  await line.getByRole('button', { name: '消息操作' }).click()
  await button('删除此消息').click()
  await button('确认删除').click()
  await waitFor('MESSAGE_DELETED')
  assert.deepEqual(await read(), [['MORE_MESSAGES_LOADED'], ['MESSAGE_SWIPED', 67], ['MESSAGE_DELETED', 67]])
})

test('Navigating back and forward never fabricates deletion, received or sent events', {
  timeout: 25000,
}, async (t) => {
  const history = ['The start', 'Our choice', 'The ending']
    .map((mes, i) => JSON.stringify({ name: i === 1 ? 'Player' : 'Guide', is_user: i === 1, mes }))
    .join('\n')
  const { page, read, post, waitFor } = await setup(t, undefined, history)
  const initial = (await post('/resume', undefined, 'GET')).chat
  const path = `/worlds/1/chats/${initial.cursor.id}`
  async function switchTo(id, revision) {
    const c = await post(`${path}/branches`, { revision, id })
    const refresh = page.waitForResponse(
      (r) => r.url().endsWith('/api/resume') && r.request().headers()['if-none-match'],
    )
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
    await refresh
    return c
  }
  const earlier = await switchTo(initial.messages[0].id, initial.cursor.revision)
  await page.locator('#chat .prose').filter({ hasText: 'The ending' }).waitFor({ state: 'detached' })
  await waitFor('navigation-1')
  await switchTo(initial.cursor.leaf, earlier.revision)
  await page.locator('#chat .prose').filter({ hasText: 'The ending' }).waitFor()
  await waitFor('navigation-2')
  const current = (await post('/resume', undefined, 'GET')).chat
  assert.deepEqual(
    initial.messages.map((m) => m.id),
    current.messages.map((m) => m.id),
  )
  assert.deepEqual(await read(), ['branch', 'branch'])
})
