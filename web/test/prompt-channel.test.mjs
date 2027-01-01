import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { apiFetch, fixture } from './fixture.mjs'

async function setup(
  t,
  script,
  { early = false, ready = true, group = false, quickReplies = [], inject = false } = {},
) {
  const bodies = []
  const id = 'tavern-bridge'
  const { page, base, post, modelURL } = await fixture(
    t,
    async (req, res) => {
      if (req.url.endsWith('/models')) return res.end(JSON.stringify({ data: [{ id: 'test' }] }))
      let body = ''
      for await (const part of req.setEncoding('utf8')) body += part
      bodies.push(JSON.parse(body))
      const event = {
        choices: [{ index: 0, delta: { role: 'assistant', content: 'Delivered' }, finish_reason: 'stop' }],
      }
      res
        .writeHead(200, { 'content-type': 'text/event-stream' })
        .end(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`)
    },
    async (root) => {
      const dir = join(root, id)
      await mkdir(dir)
      await writeFile(join(dir, 'manifest.json'), JSON.stringify({ id, name: 'Test', version: '1', apiVersion: 1 }))
      const panel = {
        start: 'preset',
        title: 'Test',
        filters: ['prompt', ...(early ? ['dialogue'] : []), ...(inject ? ['injections'] : [])],
        permissions: ['messages.read', 'preset.read', 'books.read', 'regex.read', ...(inject ? ['prompt.inject'] : [])],
        html: `<output></output><script>
      window.calls=[]
      ${early ? "NoBot.prepare(value=>({...value,text:'EARLY '+value.text}))" : ''}
      NoBot.prompt(async(stage,meta)=>{
        calls.push({stage,meta})
        document.querySelector('output').textContent=stage.stage
        ${script}
      })
      ${
        inject
          ? `NoBot.initialize().then(() => {
        injectPrompts([
          {id:'one',position:'in_chat',role:'user',content:'Temporary marker',depth:1,filter:async()=>true},
          {id:'leading',position:'before',content:'Lead marker'},
          {id:'trailing',position:'after',content:'Trail marker'},
        ], {once:true})
        NoBot.ready()
      }).catch(e=>NoBot.ready(e.message))`
          : ready
            ? 'NoBot.ready()'
            : ''
      }
      </script>`,
      }
      await writeFile(join(dir, 'index.mjs'), `export function activate({panel}) {panel(${JSON.stringify(panel)})}`)
    },
  )
  const ep = await post('/endpoints', {
    name: 'Gateway',
    baseUrl: modelURL,
    apiKey: 'private-key',
    body: { custom: 'private-field' },
  })
  const actor = await post('/characters', { name: 'Guide', greeting: 'Earlier' })
  const actors = [actor.id]
  if (group) actors.push((await post('/characters', { name: 'Guest' })).id)
  const preset = await post('/prompt-presets/import', {
    source: {
      main_prompt: 'Guide says {{lastUserMessage}}',
      temperature: 0.75,
      extensions: {
        regex_scripts: [
          { scriptName: 'Test', placement: [1], promptOnly: true, findRegex: 'EARLY', replaceString: 'FILTERED' },
        ],
        tavern_helper: { scripts: [{ type: 'script', name: 'Test', content: 'example', enabled: true }] },
      },
    },
  })
  const chat = await post('/worlds/1/chats', {
    roster: { actors, muted: [] },
    options: {
      model: `${ep.id}/test`,
      promptPreset: preset.id,
      quickReplies,
      ...(group && { mode: 'all' }),
    },
    ...(group && { history: JSON.stringify({ is_user: true, name: 'User', mes: 'Begin' }) }),
  })
  await post(`/plugins/${id}`, { revision: 0, enabled: true, values: {} }, 'PUT')
  const path = `/worlds/1/chats/${chat.id}`
  const read = async () => (await (await apiFetch(`${base}/api${path}`)).json()).messages.map((m) => m.content)
  await page.goto(base)
  const output = page.frameLocator('.live-plugins iframe').locator('output')
  const button = (name) => page.getByRole('button', { name, exact: true })
  const draft = page.locator('textarea.draft')
  await draft.fill('Current')
  return { page, read, button, bodies, draft, output }
}

test('Block estimates skip the live script and its injections while full previews keep both', async (t) => {
  const { page, button, bodies, output } = await setup(
    t,
    `
    if(stage.stage==='context')return {stage:'context'}
    return {stage:'prompt',edits:[]}
  `,
    { early: true, inject: true },
  )
  await output.waitFor({ state: 'attached' })
  await page.locator('nav').getByRole('button', { name: '生成设置' }).click()
  const pane = page.locator('.panel.left')
  await pane.getByText('提示词管理', { exact: true }).click()
  await pane.getByLabel('试算输入').fill('Current')
  const estimate = page.waitForResponse('**/prompt-preview')
  await button('计算各块 Token').click()
  const response = await estimate
  const payload = response.request().postDataJSON()
  assert.ok(payload.preset.source.id)
  assert.equal(payload.browser.injections, undefined)
  assert.equal(payload.browser.projection, undefined)
  const result = await response.json()
  assert.equal(result.messages.at(-1).content, 'Current')
  assert.doesNotMatch(JSON.stringify(result.messages), /Temporary marker|FILTERED/)
  assert.equal(await output.evaluate(() => window.calls.length), 0)
  await button('关闭面板').click()
  await button('写作工具').click()
  const preview = page.waitForResponse('**/prompt-preview')
  await button('预览提示词').click()
  const full = await (await preview).json()
  assert.match(JSON.stringify(full.messages), /Temporary marker/)
  assert.equal(full.messages.at(-1).content, 'FILTERED Current')
  assert.equal(await output.evaluate(() => window.calls.length), 2)
  assert.equal(bodies.length, 0)
})

test('Each preview and send receives its own ordered, scoped context and compiled prompt callbacks', async (t) => {
  const { page, read, button, bodies, output } = await setup(
    t,
    `
    if(stage.stage==='context')return {stage:'context',user:'Macro only'}
    const index=stage.messages.findLastIndex(m=>m.role==='user')
    return {stage:'prompt',edits:[{index,text:'Projected'}],controls:{temperature:0.35}}
  `,
    { early: true },
  )
  const submissions = []
  page.on('request', (req) => {
    if (req.method() === 'POST' && /\/(runs|prompt-preview)$/.test(req.url()))
      submissions.push(req.postDataJSON().browser.projection)
  })
  await button('写作工具').click()
  const response = page.waitForResponse('**/prompt-preview')
  await button('预览提示词').click()
  const preview = await (await response).json()
  assert.equal(preview.messages.at(-1).content, 'Projected')
  assert.equal(preview.requestParams.temperature, 0.35)
  assert.ok(
    preview.pluginChanges.some(
      (change) => change.plugin === 'tavern-bridge' && change.action === 'parameter' && change.block === 'temperature',
    ),
  )
  assert.ok(preview.pluginChanges.some((change) => change.action === 'change' && change.after === 'Projected'.length))
  assert.doesNotMatch(JSON.stringify(preview.pluginChanges), /private-field|Projected/)
  assert.equal(bodies.length, 0)
  await button('关闭').click()
  await button('发送').click()
  await page.getByText('Delivered', { exact: true }).waitFor()
  assert.equal(bodies.length, 1)
  assert.deepEqual(bodies[0].messages, preview.messages)
  assert.equal(bodies[0].temperature, preview.requestParams.temperature)
  assert.equal(bodies[0].custom, 'private-field')
  const calls = await output.evaluate(() => window.calls)
  assert.deepEqual(
    calls.map(({ stage, meta }) => [stage.stage, meta.preview]),
    [
      ['context', true],
      ['prompt', true],
      ['context', false],
      ['prompt', false],
    ],
  )
  assert.equal(submissions.length, 2)
  assert.notEqual(submissions[0].channel, submissions[1].channel)
  for (const [index, { stage, meta }] of calls.entries()) {
    const submitted = submissions[Math.floor(index / 2)]
    assert.equal(submitted.tokens.length, 1)
    assert.equal(meta.turn, submitted.channel)
    assert.deepEqual(meta.operation, { type: 'ask' })
    assert.ok(!JSON.stringify(calls).includes(submitted.tokens[0]))
    if (stage.stage === 'prompt') {
      assert.equal(stage.params.temperature, 0.75)
      assert.ok(stage.messages.some((m) => m.role === 'system' && m.content.includes('Guide says Macro only')))
      assert.equal(stage.messages.at(-1).content, 'FILTERED Current')
    }
  }
  assert.doesNotMatch(JSON.stringify(calls), /private-key|private-field/)
  assert.deepEqual(await read(), ['Earlier', 'Current', 'Delivered'])
})

test('A one-shot injection survives preview, runs once and leaves history untouched', async (t) => {
  const { page, button, read, bodies, draft } = await setup(
    t,
    "return stage.stage==='context'?{stage:'context'}:{stage:'prompt',edits:[]}",
    { inject: true },
  )
  await button('写作工具').click()
  const response = page.waitForResponse('**/prompt-preview')
  await button('预览提示词').click()
  const preview = await (await response).json()
  assert.match(JSON.stringify(preview.messages), /Temporary marker/)
  const main = preview.messages.findIndex((m) => m.content.includes('Guide says'))
  assert.equal(preview.messages[main - 1]?.content, 'Lead marker')
  assert.equal(preview.messages[main + 1]?.content, 'Trail marker')
  assert.equal(bodies.length, 0)
  await button('关闭').click()
  await button('发送').click()
  const delivered = page.locator('#chat article[data-id]').getByText('Delivered', { exact: true })
  await delivered.waitFor()
  assert.deepEqual(bodies[0].messages, preview.messages)
  await draft.fill('Later')
  await button('发送').click()
  await delivered.nth(1).waitFor()
  assert.equal(bodies.length, 2)
  assert.doesNotMatch(JSON.stringify(bodies[1].messages), /Temporary marker|Lead marker|Trail marker/)
  assert.deepEqual(await read(), ['Earlier', 'Current', 'Delivered', 'Later', 'Delivered'])
})

test('Commands and quick replies use the same projection as typing and do not consume unrelated drafts', async (t) => {
  const { page, button, read, bodies, draft, output } = await setup(
    t,
    `
    if(stage.stage==='context') return {stage:'context'}
    const index=stage.messages.findLastIndex(m=>m.role==='user')
    return {stage:'prompt',edits:[{index,text:'Projected'}]}
  `,
    { early: true, quickReplies: [{ label: 'Talk', text: 'Quick' }] },
  )
  await draft.fill('/ask Current')
  await button('发送').click()
  await button('执行命令').click()
  await page.locator('#chat article[data-id]').getByText('Delivered', { exact: true }).waitFor()
  assert.equal(await draft.inputValue(), '')
  await draft.fill('Do not overwrite')
  await button('写作工具').click()
  await button('命令与快捷回复').click()
  await button('执行快捷回复').click()
  await page.locator('#chat article[data-id]').getByText('Delivered', { exact: true }).nth(1).waitFor()
  assert.equal(await draft.inputValue(), 'Do not overwrite')
  assert.deepEqual(await read(), ['Earlier', 'Current', 'Delivered', 'Quick', 'Delivered'])
  assert.deepEqual(
    bodies.map((body) => body.messages.at(-1).content),
    ['Projected', 'Projected'],
  )
  assert.deepEqual(await output.evaluate(() => window.calls.map((call) => call.stage.stage)), [
    'context',
    'prompt',
    'context',
    'prompt',
  ])
})

test('Automatic replies project each speaker with the latest committed revision in a single job', async (t) => {
  const { page, button, read, bodies, draft, output } = await setup(
    t,
    `
    if(stage.stage==='context') return {stage:'context'}
    return {stage:'prompt',edits:[],controls:{temperature:0.37}}
  `,
    { group: true },
  )
  const runs = []
  page.on('request', (req) => {
    if (req.method() === 'POST' && req.url().endsWith('/runs')) runs.push(req.postDataJSON())
  })
  await draft.fill('/auto 2')
  await button('发送').click()
  await button('执行命令').click()
  await page.locator('#chat article[data-id]').getByText('Delivered', { exact: true }).nth(1).waitFor()
  assert.equal(runs.length, 1)
  const calls = await output.evaluate(() => window.calls)
  assert.deepEqual(
    calls.map(({ stage }) => stage.stage),
    ['context', 'prompt', 'context', 'prompt'],
  )
  assert.equal(calls[0].meta.revision, runs[0].revision)
  assert.ok(calls[2].meta.revision > calls[0].meta.revision)
  assert.deepEqual(
    bodies.map((body) => body.temperature),
    [0.37, 0.37],
  )
  assert.deepEqual(await read(), ['Begin', 'Delivered', 'Delivered'])
})

test('A malformed or failed prompt callback is rejected and never falls through to the model', async (t) => {
  const { page, button, read, bodies, draft } = await setup(
    t,
    `
    if(calls.length === 1) throw Error('hidden detail')
    return {stage:'prompt',edits:[],controls:{model:'forbidden'}}
  `,
  )
  for (let i = 0; i < 2; i++) {
    const rejected = page.waitForRequest(
      (req) => req.url().includes('/prompt-channel/') && req.postDataJSON().reply?.value === null,
    )
    await button('发送').click()
    await rejected
    await button('发送').waitFor()
    assert.equal(await draft.inputValue(), 'Current')
    assert.equal(bodies.length, 0)
    assert.doesNotMatch(await page.locator('body').innerText(), /hidden detail/)
    assert.deepEqual(await read(), ['Earlier'])
  }
})

test('Stopping a turn during an iframe callback discards late answers without starting inference', async (t) => {
  const { page, button, bodies, draft, output, read } = await setup(
    t,
    `
    if (stage.stage==='context') {
      window.stall=stage.text==='Current'
      return {stage:'context'}
    }
    if(window.stall) await new Promise(()=>{})
    return {stage:'prompt',edits:[]}
  `,
  )
  const replies = []
  page.on('request', (req) => {
    if (req.url().includes('/prompt-channel/') && req.postDataJSON().reply) replies.push(req.postDataJSON().reply)
  })
  await button('发送').click()
  await output.filter({ hasText: 'prompt' }).waitFor({ state: 'attached' })
  await button('停止').click()
  await button('发送').waitFor()
  assert.equal(await draft.inputValue(), 'Current')
  assert.deepEqual(await read(), ['Earlier'])
  assert.equal(replies.length, 1)
  assert.equal(bodies.length, 0)
  await draft.fill('Next')
  await button('发送').click()
  await page.getByText('Delivered', { exact: true }).waitFor()
  assert.equal(bodies.length, 1)
  assert.equal(bodies[0].messages.at(-1).content, 'Next')
  assert.equal(await output.evaluate(() => window.calls.length), 2)
})

test('Stopping during preset startup never opens a ticket or posts the pending draft', async (t) => {
  const { page, button, draft, output, bodies } = await setup(t, 'return {stage:"context"}', { ready: false })
  const requests = []
  page.on('request', (req) => {
    if (req.method() === 'POST' && /\/(runs|prompt-channel)$/.test(req.url())) requests.push(req.url())
  })
  await output.waitFor({ state: 'attached' })
  await page.evaluate(() => {
    window.submits = 0
    document.querySelector('.draft-form').addEventListener('submit', () => window.submits++)
  })
  await button('发送').click()
  await button('停止').click()
  await button('发送').waitFor()
  await output.evaluate(() => NoBot.ready())
  assert.equal(await page.evaluate(() => window.submits), 1)
  assert.equal(await draft.inputValue(), 'Current')
  assert.equal(requests.length, 0)
  assert.equal(bodies.length, 0)
})

test('Closing an unfinished preview cannot deliver its late edits to a subsequent turn', async (t) => {
  const { page, button, output, bodies } = await setup(
    t,
    `
    if (stage.stage === 'context') return {stage:'context'}
    if (!meta.preview) return {stage:'prompt',edits:[]}
    await new Promise(()=>{})
    return {stage:'prompt',edits:[{index:stage.messages.length-1,text:'stale'}]}
  `,
  )
  const replies = []
  page.on('request', (req) => {
    if (req.url().includes('/prompt-channel/') && req.postDataJSON().reply) replies.push(req.postDataJSON().reply.value)
  })
  await button('写作工具').click()
  await button('预览提示词').click()
  await output.filter({ hasText: 'prompt' }).waitFor({ state: 'attached' })
  await button('关闭').click()
  await button('发送').click()
  await page.getByText('Delivered', { exact: true }).waitFor()
  assert.equal(await output.evaluate(() => window.calls.length), 2)
  assert.equal(bodies.length, 1)
  assert.equal(bodies[0].messages.at(-1).content, 'Current')
  assert.deepEqual(
    replies.map((r) => r.stage),
    ['context', 'context', 'prompt'],
  )
})
