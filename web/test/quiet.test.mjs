import assert from 'node:assert/strict'
import { test } from 'node:test'
import { answer } from './confirmation.mjs'
import { apiFetch, fixture } from './fixture.mjs'

async function setup(t, script = false) {
  const received = []
  const started = Promise.withResolvers()
  const stopped = Promise.withResolvers()
  const { page, base, post } = await fixture(t, async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    const input = JSON.parse(body)
    received.push(input.messages)
    if (body.includes('Keep waiting')) {
      res.once('close', stopped.resolve)
      started.resolve()
      return
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(
      `data: ${JSON.stringify({ id: 'test', model: 'test', choices: [{ index: 0, delta: { role: 'assistant', content: 'Just a draft' }, finish_reason: body.includes('Truncated') ? 'length' : 'stop' }] })}\n\ndata: [DONE]\n\n`,
    )
  })
  const options = { model: 'compatible/test' }
  if (script) {
    const preset = await post('/prompt-presets/import', {
      source: {
        main_prompt: 'Main',
        extensions: {
          tavern_helper: {
            scripts: [
              {
                type: 'script',
                name: 'Check',
                enabled: true,
                content:
                  "document.body.append(Object.assign(document.createElement('span'),{id:'loaded',hidden:true}))",
              },
            ],
          },
        },
      },
    })
    options.promptPreset = preset.id
    await post('/plugins/nobot.scripts', { enabled: true, revision: 0, values: { draft: true } }, 'PUT')
  }
  const actor = await post('/characters', {
    name: 'A',
    greeting: 'First message',
    description: 'PRIVATE_CARD',
    publicDescription: 'PUBLIC_CARD',
  })
  const chat = await post('/worlds/1/chats', { roster: { actors: [actor.id], muted: [] }, options })
  await page.goto(base)
  const read = async () => (await (await apiFetch(`${base}/api/resume`)).json()).chat
  const button = (name) => page.getByRole('button', { name, exact: true })
  return { page, chat, read, received, button, started: started.promise, stopped: stopped.promise }
}
test('Only an explicit per-call confirmation can add full profiles to a script draft', async (t) => {
  const { page, received } = await setup(t, true)
  const marker = page.frameLocator('iframe[title="NoBot Scripts"]').locator('#loaded')
  await marker.waitFor({ state: 'attached' })
  const run = (flags = {}) =>
    marker.evaluate((_, flags) => NoBot.generateDraft({ mode: 'context', prompt: 'Suggest', ...flags }), flags)
  await assert.rejects(run({ includeProfiles: true }))
  const label = /请求静默生成草稿/
  const first = run()
  await page.getByRole('checkbox', { name: /本次允许模型/ }).check()
  await page.getByRole('button', { name: '允许本次生成' }).click()
  await first
  assert.match(JSON.stringify(received[0]), /PRIVATE_CARD/)
  const next = run()
  await answer(page, label, '允许本次生成')
  await next
  assert.doesNotMatch(JSON.stringify(received[1]), /PRIVATE_CARD/)
  assert.match(JSON.stringify(received[1]), /PUBLIC_CARD/)
  const details = marker.evaluate(() =>
    NoBot.generateDraftResult({ mode: 'raw', messages: [{ role: 'user', content: 'Truncated' }] }),
  )
  await answer(page, label, '允许本次生成')
  const result = await details
  assert.equal(result.truncated, true)
  assert.equal(result.finishReason, 'length')
  assert.equal(result.text, 'Just a draft')
})
test('A quiet command offers a draft without saving a turn or replacing unrelated input', async (t) => {
  const { page, chat, read, received, button } = await setup(t)
  await page.locator('.draft').fill('Preserve this')
  await button('写作工具').click()
  await button('命令与快捷回复').click()
  await page.getByLabel('命令内容').fill('/draft Suggest a move')
  await button('执行命令').click()
  await page.getByRole('dialog').getByText('Just a draft', { exact: true }).waitFor()
  assert.equal(await page.locator('.draft').inputValue(), 'Preserve this')
  await button('放入输入框').click()
  assert.equal(await page.locator('.draft').inputValue(), 'Just a draft')
  assert.equal((await read()).cursor.revision, chat.revision)
  assert.equal(received.length, 1)
  assert.match(JSON.stringify(received), /First message/)
})

test('Script drafts need confirmation per request, raw mode excludes chat, and cancellation stops the job', {
  timeout: 30000,
}, async (t) => {
  const { page, read, chat, received, started, stopped } = await setup(t, true)
  const frame = page.frameLocator('iframe[title="NoBot Scripts"]')
  const marker = frame.locator('#loaded')
  await marker.waitFor({ state: 'attached' })
  const generate = (prompt) =>
    marker.evaluate(async (_, content) => {
      try {
        return await NoBot.generateDraft({ mode: 'raw', messages: [{ role: 'user', content }] })
      } catch (err) {
        return err.message
      }
    }, prompt)
  const label = /请求静默生成草稿/
  const rejected = generate('Decline')
  await answer(page, label, '取消')
  assert.match(await rejected, /取消/)
  assert.equal(received.length, 0)
  const accepted = generate('Only this')
  const detail = await answer(page, label, '允许本次生成')
  assert.match(detail, /Only this/)
  assert.equal(await accepted, 'Just a draft')
  assert.deepEqual(
    received[0].map((m) => m.content),
    ['Only this'],
  )
  const waiting = generate('Keep waiting')
  await answer(page, label, '允许本次生成')
  await started
  assert.equal((await read()).run, null)
  await page.getByText('插件正在生成草稿…').waitFor()
  await page.getByLabel('消息草稿').fill('Next line')
  assert.equal(await page.getByRole('button', { name: '发送', exact: true }).count(), 0)
  assert.equal(await marker.evaluate(() => NoBot.cancelDraft()), true)
  await page.getByRole('button', { name: '发送', exact: true }).waitFor()
  assert.equal(await page.getByLabel('消息草稿').inputValue(), 'Next line')
  assert.match(await waiting, /取消/)
  await stopped
  const latest = await read()
  assert.equal(latest.run, null)
  assert.equal(latest.cursor.revision, chat.revision)
  assert.equal(latest.messages.length, 1)
})
