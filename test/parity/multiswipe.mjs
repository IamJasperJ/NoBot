import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fixture } from '../../web/test/fixture.mjs'
import { configure, guideCard, reference } from './reference.mjs'

test('Both hosts stream the first choice and retain ordered swipes from a single request', {
  timeout: 150000,
}, async (t) => {
  const requests = []
  const host = await fixture(t, async (req, res) => {
    if (req.method === 'GET')
      return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: [{ id: 'test' }] }))
    let body = ''
    for await (const chunk of req) body += chunk
    const { n, stream } = JSON.parse(body)
    requests.push({ n, stream })
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const send = (index, content, finish_reason = null) => {
      const choices = [{ index, delta: { content }, finish_reason }]
      res.write(
        `data: ${JSON.stringify({ id: 'replay', object: 'chat.completion.chunk', model: 'test', choices })}\n\n`,
      )
    }
    send(0, 'Main')
    send(1, 'Other')
    send(2, 'Last')
    send(1, ' B', 'stop')
    send(0, ' A', 'stop')
    send(2, ' C', 'stop')
    res.end('data: [DONE]\n\n')
  })
  const page = await reference(t, host)
  const card = guideCard()
  const preset = await configure(page, host.modelURL, card)
  await page.evaluate(async () => {
    const { oai_settings } = await import('/scripts/openai.js')
    oai_settings.n = 3
    const s = await import('/script.js')
    $('#send_textarea').val('Question')
    await s.Generate('normal')
  })
  await page.waitForFunction(() => SillyTavern.getContext().chat.at(-1)?.swipes?.length === 3)
  const expected = await page.evaluate(() => SillyTavern.getContext().chat.at(-1).swipes)
  assert.deepEqual(expected, ['Main A', 'Other B', 'Last C'])
  const { post, base } = host
  const { id } = await post('/prompt-presets/import', { source: { ...preset, n: 3, stream_openai: true } })
  const { name, description, first_mes: greeting } = card.data
  const actor = await post('/characters', { name, description, greeting })
  const chat = await post('/worlds/1/chats', {
    roster: { actors: [actor.id], muted: [] },
    options: { model: 'compatible/test', promptPreset: id },
  })
  await host.page.goto(base)
  await host.page.locator('.draft').fill('Question')
  await host.page.getByRole('button', { name: '发送', exact: true }).click()
  const path = `/worlds/1/chats/${chat.id}`
  await host.page.getByText('Main A', { exact: true }).first().waitFor()
  await host.page.getByRole('button', { name: '让角色接话', exact: true }).waitFor()
  const saved = await post(path, undefined, 'GET')
  assert.equal(saved.messages.at(-1).content, expected[0])
  const siblings = await post(`${path}/messages/${saved.cursor.leaf}/alternatives`, undefined, 'GET')
  assert.deepEqual(
    siblings.map((s) => s.preview),
    expected,
  )
  assert.deepEqual(requests, [
    { n: 3, stream: true },
    { n: 3, stream: true },
  ])
})
