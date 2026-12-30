import assert from 'node:assert/strict'
import { test } from 'node:test'
import { presetApi } from '../../src/plugins/sdk/presets.js'
import { apiFetch, fixture } from './fixture.mjs'

const display = {
  id: 'visible',
  scriptName: '屏幕颜色',
  findRegex: '/raw-(\\d+)/g',
  replaceString: 'shown-$1',
  placement: [2],
  markdownOnly: true,
  disabled: false,
}

async function setup(t, extensions) {
  const { page, base, post } = await fixture(t)
  await post('/app-settings', { model: 'compatible/test' }, 'PATCH')
  const preset = await post('/prompt-presets/import', { source: { name: 'Waves', main_prompt: 'Test', extensions } })
  const actor = await post('/characters', {
    name: 'Guide',
    greeting: 'raw-21',
    extensions: { regex_scripts: [{ ...display, scriptName: '卡内示例', findRegex: '/not-here/g' }] },
  })
  const chat = await post('/worlds/1/chats', {
    roster: { actors: [actor.id], muted: [] },
    options: { promptPreset: preset.id },
  })
  const path = `/worlds/1/chats/${chat.id}`
  const get = async (suffix = '') => (await apiFetch(`${base}/api${path}${suffix}`)).json()
  const preview = async () =>
    post(`${path}/prompt-preview`, {
      revision: (await get()).cursor.revision,
      operation: { type: 'ask', text: 'raw-13' },
    })
  const panel = page.locator('#regex')
  const button = (name, scope = page) => scope.getByRole('button', { name, exact: true })
  const rule = (name) => panel.getByRole('checkbox', { name: `启用规则 · Waves · ${name}`, exact: true })
  const toggle = panel.getByRole('checkbox', { name: '启用本会话正则', exact: true })
  const line = (value) => page.locator('#chat .prose').getByText(value, { exact: true })
  async function open() {
    await button('会话菜单').click()
    await button('正则规则').click()
    await panel.getByText('预设正则', { exact: true }).waitFor()
  }
  await page.setViewportSize({ width: 360, height: 740 })
  await page.goto(base)
  await open()
  return { page, panel, button, rule, open, toggle, get, line, preview }
}

test('Imported command, book and reasoning placements agree in the panel and SDK', async (t) => {
  const { panel, get, rule } = await setup(t, {
    regex_scripts: [{ ...display, placement: [3, 5, 6], markdownOnly: false, promptOnly: true }],
  })
  await panel.getByText(/命令文本.*世界书条目.*公开推理片段/).waitFor()
  assert.ok(await rule('屏幕颜色').isChecked())
  const state = await get('/regex')
  const api = presetApi({ read: () => state })
  const [script] = api.getTavernRegexes({ type: 'preset' })
  assert.deepEqual(script.source, {
    user_input: false,
    ai_output: false,
    slash_command: true,
    world_info: true,
    reasoning: true,
  })
  assert.deepEqual(script.destination, { display: false, prompt: true })
  assert.equal((await get()).messages[0].displayContent, undefined)
})

test('Preset defaults apply immediately and a chat pause preserves selected rules', async (t) => {
  const scripts = [
    { ...display, trimStrings: ['remove-only-this'], runOnEdit: true },
    {
      ...display,
      id: 'context',
      scriptName: '模型颜色',
      replaceString: 'model-$1',
      placement: [1, 2],
      markdownOnly: false,
      promptOnly: true,
    },
    { ...display, id: 'manual', scriptName: '可选规则', disabled: true },
    { ...display, id: 'script', scriptName: '互动界面', replaceString: '<script>window.mustNotRun = true</script>' },
    {
      ...display,
      id: 'plain',
      scriptName: '纯文本样式',
      findRegex: '/no-match/g',
      replaceString: '<style>.x {color:red}</style><div>Title</div>',
    },
    ...Array.from({ length: 5 }, (_, i) => ({
      ...display,
      id: `rule-${i}`,
      scriptName: `其他规则${i}`,
      disabled: true,
    })),
  ]
  const mirror = scripts.map((s, index) => (index ? s : { ...s, disabled: true }))
  const { page, panel, button, rule, open, toggle, get, line, preview } = await setup(t, {
    regex_scripts: scripts,
    SPreset: { RegexBinding: { regexes: mirror } },
  })
  await panel.getByText('角色卡正则', { exact: true }).waitFor()
  await panel.getByText('会话规则', { exact: true }).waitFor()
  await panel.getByText(/采用标准预设的开关/).waitFor()
  await panel.getByText(/静态富文本/).waitFor()
  assert.equal(await rule('屏幕颜色').count(), 1)
  assert.equal(await rule('屏幕颜色').isChecked(), true)
  await line('shown-21').waitFor({ state: 'attached' })
  await button('全部停用', panel.locator('.regex-card').filter({ hasText: 'Waves' })).click()
  await line('raw-21').waitFor({ state: 'attached' })
  await page.reload()
  await open()
  assert.equal(await rule('屏幕颜色').isChecked(), false)
  await panel.getByRole('button', { name: /屏幕颜色/ }).click()
  await panel.getByText('["remove-only-this"]', { exact: true }).waitFor()
  await panel.getByText(/原预设的编辑触发标记 · true/).waitFor()
  assert.ok(await rule('互动界面').isDisabled())
  assert.ok(await toggle.isChecked())
  await line('raw-21').waitFor({ state: 'attached' })
  const search = panel.getByRole('searchbox', { name: '搜索规则 · Waves' })
  await search.fill('模型')
  assert.equal(await rule('屏幕颜色').count(), 0)
  await rule('模型颜色').waitFor()
  await search.clear()
  assert.ok(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth))
  await button('恢复跟随预设').click()
  await line('shown-21').waitFor({ state: 'attached' })
  assert.ok(await rule('屏幕颜色').isChecked())
  assert.ok(await rule('模型颜色').isChecked())
  assert.equal(await rule('可选规则').isChecked(), false)
  assert.equal(await rule('互动界面').isChecked(), false)
  assert.equal(await panel.getByLabel('启用规则 · Guide · 卡内示例').isChecked(), false)
  assert.equal((await get()).messages[0].content, 'raw-21')
  const active = JSON.stringify((await preview()).messages)
  assert.match(active, /model-21/)
  assert.match(active, /model-13/)
  await toggle.click()
  await line('raw-21').waitFor({ state: 'attached' })
  await panel.getByText(/正则已暂停/).waitFor()
  await page.reload()
  await open()
  assert.equal(await toggle.isChecked(), false)
  assert.ok(await rule('模型颜色').isChecked())
  const paused = JSON.stringify((await preview()).messages)
  assert.match(paused, /raw-21/)
  assert.match(paused, /raw-13/)
  await toggle.click()
  await line('shown-21').waitFor({ state: 'attached' })
  await rule('屏幕颜色').click()
  await line('raw-21').waitFor({ state: 'attached' })
  assert.ok(await rule('模型颜色').isChecked())
  assert.equal(await page.evaluate(() => window.mustNotRun), undefined)
})

test('SPreset-only rules show their source and can be disabled independently of character rules', async (t) => {
  const { panel, button, line } = await setup(t, { SPreset: { RegexBinding: { regexes: [display] } } })
  const group = panel.locator('.regex-card').filter({ hasText: 'Waves' })
  await group.getByText(/SPreset/).waitFor()
  assert.equal(await button('恢复跟随预设', group).isDisabled(), true)
  await line('shown-21').waitFor({ state: 'attached' })
  await button('按原卡启用').click()
  const checked = panel.getByLabel('启用规则 · Guide · 卡内示例')
  await checked.waitFor()
  await button('全部停用', group).click()
  await line('raw-21').waitFor({ state: 'attached' })
  assert.ok(await checked.isChecked())
})

test('A split tag uses the active hide or fold rule for both streaming and completed replies', async (t) => {
  let pending = Promise.withResolvers()
  const { base, page, post } = await fixture(t, (req, res) => {
    req.resume()
    const send = (text, done = false) => {
      const chunk = {
        id: 'reply',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'test',
        choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: done ? 'stop' : null }],
      }
      if (!res.headersSent) res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify(chunk)}\n\n`)
      if (done) res.end('data: [DONE]\n\n')
    }
    send('<si')
    pending.resolve(send)
  })
  await post('/app-settings', { model: 'compatible/test' }, 'PATCH')
  const section = { placement: [2], markdownOnly: true, findRegex: '/<side>([\\s\\S]*?)<\\/side>/g' }
  const preset = await post('/prompt-presets/import', {
    source: {
      name: 'Formatting',
      main_prompt: 'Reply',
      extensions: {
        regex_scripts: [
          { ...section, id: 'hide', disabled: true, replaceString: '' },
          { ...section, id: 'fold', replaceString: '<details><summary>Footnote</summary>$1</details>' },
        ],
      },
    },
  })
  const chat = await post('/worlds/1/chats', {
    roster: { actors: [], muted: [] },
    options: { promptPreset: preset.id },
  })
  const path = `/worlds/1/chats/${chat.id}`
  const read = async (suffix) => (await apiFetch(`${base}/api${path}${suffix}`)).json()
  const button = (name) => page.getByRole('button', { name, exact: true })
  for (const hide of [false, true]) {
    if (hide) {
      const state = await read('/regex')
      await post(
        `${path}/regex/presets/${preset.id}`,
        { revision: state.revision, fingerprint: state.preset.fingerprint, enabled: [0, 1] },
        'PUT',
      )
    }
    await page.goto(base)
    await page.getByLabel('消息草稿').fill('Question')
    const started = page.waitForResponse(
      (r) => r.url().includes('/runs/') && r.headers()['content-type']?.includes('event-stream'),
    )
    await button('发送').click()
    await started
    const live = page.locator('article.stream .prose').last()
    await live.waitFor({ state: 'attached' })
    const send = await pending.promise
    pending = Promise.withResolvers()
    send('de>inner</side>\n\nVisible')
    await page.waitForFunction(() => document.querySelector('article.stream .prose')?.textContent.includes('Visible'))
    assert.doesNotMatch(await live.innerText(), /inner|<side>/)
    assert.equal(await live.locator('details').count(), hide ? 0 : 1)
    send(' answer', true)
    await page.locator('article.stream').waitFor({ state: 'detached' })
    const last = page.locator('article[data-id] .prose').last()
    await last.getByText('Visible answer', { exact: true }).waitFor()
    assert.doesNotMatch(await last.innerText(), /inner|<side>/)
    assert.equal(await last.locator('details').count(), hide ? 0 : 1)
    if (!hide) {
      await last.locator('summary').click()
      assert.match(await last.innerText(), /inner/)
    }
    const { messages } = await read('')
    assert.equal(messages.at(-1).content, '<side>inner</side>\n\nVisible answer')
  }
})

test('Appending with depth rules only refreshes affected rows and keeps earlier pages in the reader', async (t) => {
  const { page, base, post } = await fixture(t, (req, res) => {
    req.resume()
    const frame = {
      id: 'next',
      model: 'test',
      object: 'chat.completion.chunk',
      created: 1,
      choices: [{ index: 0, delta: { role: 'assistant', content: 'raw-NEW' }, finish_reason: 'stop' }],
    }
    res
      .writeHead(200, { 'content-type': 'text/event-stream' })
      .end(`data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`)
  })
  await post('/app-settings', { model: 'compatible/test' }, 'PATCH')
  const preset = await post('/prompt-presets/import', {
    source: {
      main_prompt: 'Demo',
      extensions: { regex_scripts: [{ ...display, findRegex: '/raw-(\\w+)/g', maxDepth: 2 }] },
    },
  })
  const actor = await post('/characters', { name: 'Alice' })
  await post('/worlds/1/chats', {
    roster: { actors: [actor.id], muted: [] },
    options: { promptPreset: preset.id },
    history: Array.from({ length: 80 }, (_, i) =>
      JSON.stringify({ is_user: false, name: actor.name, mes: `raw-${i}` }),
    ).join('\n'),
  })
  await page.goto(base)
  const button = (name) => page.getByRole('button', { name, exact: true })
  const line = (text) => page.locator('#chat .prose').getByText(text, { exact: true })
  await button('加载更早的消息').click()
  await line('raw-0').waitFor({ state: 'attached' })
  await line('shown-77').waitFor({ state: 'attached' })
  const pages = []
  page.on('request', (request) => {
    if (request.url().includes('/messages?before=')) pages.push(request.url())
  })
  const response = page.waitForResponse(
    (r) => r.url() === `${base}/api/resume` && !!r.request().headers()['x-nobot-run'],
  )
  await page.locator('textarea.draft').fill('Go')
  await button('发送').click()
  const { chat, delta } = await (await response).json()
  assert.equal(delta.refreshed, 3)
  assert.equal(chat.messages.length, 5)
  await line('shown-NEW').waitFor({ state: 'attached' })
  await line('raw-77').waitFor({ state: 'attached' })
  await line('shown-79').waitFor({ state: 'attached' })
  assert.equal(await page.locator('#chat').getAttribute('data-loaded'), '82')
  assert.deepEqual(pages, [])
})
