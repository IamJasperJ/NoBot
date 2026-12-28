import assert from 'node:assert/strict'
import { test } from 'node:test'
import { apiFetch, fixture } from './fixture.mjs'

async function setup(t, respond, source) {
  let calls = 0
  const { page, post, base } = await fixture(t, (req, res) => {
    req.resume()
    respond(res, ++calls)
  })
  const model = `compatible/${'demo-model-'.repeat(10)}test`
  await post('/app-settings', { model }, 'PATCH')
  const actor = await post('/characters', { name: 'A', greeting: 'Hello' })
  const promptPreset = source ? (await post('/prompt-presets/import', { source })).id : undefined
  const chat = await post('/worlds/1/chats', { roster: { actors: [actor.id], muted: [] }, options: { promptPreset } })
  await page.goto(base)
  const draft = page.locator('textarea.draft')
  const button = (name) => page.getByRole('button', { name, exact: true })
  const toast = page.getByRole('main').locator('.toast[data-kind=error]')
  const history = async () => (await (await apiFetch(`${base}/api/worlds/1/chats/${chat.id}`)).json()).messages
  return { page, draft, button, toast, history, calls: () => calls }
}

function answer(res, delta, reason = 'stop') {
  const frame = {
    id: 'demo',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'test',
    choices: [{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: reason }],
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' }).end(`data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`)
}

test('A provider failure is actionable on mobile without echoing its body or replaying edited input', async (t) => {
  const { page, draft, button, toast, calls, history } = await setup(t, (res) => {
    res.writeHead(400, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        error: { type: 'invalid_request_error', message: 'Rejected request. private-upstream local-web-test' },
      }),
    )
  })
  await page.setViewportSize({ width: 360, height: 620 })
  await draft.fill('Keep this draft')
  await button('发送').click()
  await toast.getByRole('alert').waitFor()
  assert.match(await toast.innerText(), /模型服务拒绝了请求/)
  await button('展开详情').click()
  assert.equal(await button('收起详情').getAttribute('aria-expanded'), 'true')
  const text = await toast.innerText()
  assert.match(text, /MODEL_REQUEST_FAILED/)
  assert.match(text, /400/)
  assert.doesNotMatch(text, /Rejected request|private-upstream|local-web-test|Keep this draft/)
  assert.ok(await toast.evaluate((node) => node.scrollWidth <= node.clientWidth))
  const header = await toast.getByRole('alert').boundingBox()
  const details = await toast.locator('.toast-details').boundingBox()
  assert.ok(details.y >= header.y + header.height)
  await toast.getByText('任务编号', { exact: true }).scrollIntoViewIfNeeded()
  assert.ok(await button('收起详情').isVisible())
  await button('收起详情').click()
  await button('重试生成').waitFor()
  assert.equal(await draft.inputValue(), 'Keep this draft')
  await draft.fill('Edited draft')
  await button('重试生成').waitFor({ state: 'detached' })
  await button('关闭提示').click()
  await toast.waitFor({ state: 'detached' })
  assert.equal(await draft.inputValue(), 'Edited draft')
  assert.equal(calls(), 1)
  assert.equal((await history()).length, 1)
  assert.equal(
    await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]).includes('Rejected request')),
    false,
  )
})

test('Only a manual retry submits a failed question again and saves a nonempty length-limited reply once', async (t) => {
  const { page, draft, button, toast, calls, history } = await setup(t, (res, n) =>
    n === 1
      ? answer(res, { reasoning_content: 'private-thinking' })
      : answer(res, { content: 'Saved answer' }, 'length'),
  )
  await draft.fill('Question')
  await button('发送').click()
  await toast.getByRole('alert').waitFor()
  assert.match(await toast.innerText(), /只返回了思考/)
  await button('展开详情').click()
  const text = await toast.innerText()
  assert.match(text, /REASONING_ONLY_REPLY/)
  assert.match(text, /200/)
  assert.doesNotMatch(text, /private-thinking/)
  assert.equal(calls(), 1)
  await button('重试生成').click()
  await page.getByText('回复已达输出上限，可使用续写。', { exact: true }).waitFor()
  assert.equal(calls(), 2)
  assert.equal(await toast.count(), 0)
  assert.deepEqual(
    (await history()).map((x) => x.content),
    ['Hello', 'Question', 'Saved answer'],
  )
})

test('Retrying a follow-up never sends a new draft', async (t) => {
  const { page, draft, button, toast, calls, history } = await setup(t, (res, n) =>
    answer(res, n === 1 ? {} : { content: 'Continued' }),
  )
  await button('让角色接话').click()
  await toast.getByRole('alert').waitFor()
  assert.equal(calls(), 1)
  await draft.fill('A different question')
  await button('重试生成').click()
  await page.locator('article[data-id]').getByText('Continued', { exact: true }).waitFor()
  assert.equal(await draft.inputValue(), 'A different question')
  assert.equal(calls(), 2)
  assert.deepEqual(
    (await history()).map((x) => x.content),
    ['Hello', 'Continued'],
  )
})

test('Invalid continuation markup stays out of the transcript and a manual retry recovers the same message', async (t) => {
  const first = ['<to', 'ol_ca', 'll>', 'private-tool-call', '</tool_call>']
  const { page, draft, button, toast, calls, history } = await setup(
    t,
    (res, n) => {
      if (n > 1) return answer(res, { content: ' again.' })
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      for (const [index, content] of first.entries()) {
        const frame = {
          id: 'test',
          model: 'test',
          created: 1,
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: { content }, finish_reason: index === first.length - 1 ? 'stop' : null }],
        }
        res.write(`data: ${JSON.stringify(frame)}\n\n`)
      }
      res.end('data: [DONE]\n\n')
    },
    { name: 'With prefill', main_prompt: 'Scene', continue_prefill: true },
  )
  await page.setViewportSize({ width: 375, height: 760 })
  await draft.fill('Unsent draft')
  const old = (await history())[0]
  await button('写作工具').click()
  await button('续写最后一条回复').click()
  await toast.getByRole('alert').waitFor()
  assert.match(await toast.innerText(), /续写时使用上一条回复预填/)
  assert.doesNotMatch(await page.locator('body').innerText(), /private-tool-call|<tool_call>/)
  await button('展开详情').click()
  assert.match(await toast.innerText(), /MODEL_TOOL_MARKUP/)
  assert.equal(await draft.inputValue(), 'Unsent draft')
  assert.deepEqual(await history(), [old])
  assert.equal(calls(), 1)
  await button('重试生成').click()
  await page.locator('article[data-id]').getByText('Hello again.', { exact: true }).waitFor()
  const after = await history()
  assert.equal(after.length, 1)
  assert.equal(after[0].id, old.id)
  assert.equal(after[0].content, 'Hello again.')
  assert.equal(calls(), 2)
  assert.equal(await draft.inputValue(), 'Unsent draft')
})
