import assert from 'node:assert/strict'
import { test } from 'node:test'
import { expandTemplate } from '../../src/macros/engine.ts'
import { substitute } from '../../src/plugins/sdk/macros.js'
import { readScope } from '../../src/variables/macros.ts'
import { VariableTurn } from '../../src/variables/runtime.ts'
import { apiFetch, fixture } from './fixture.mjs'

test('Scripts use native conditionals, typed variables, and time without invoking writes or inaccessible scopes', () => {
  const chat = [
    { is_user: true, mes: 'Hello {{char}}', id: 1 },
    { is_system: true, mes: 'hidden' },
    { is_user: false, mes: 'opaque', reference: true },
  ]
  const state = { name1: 'Lin', name2: 'Guide', chat, characters: [{ name: 'Guide' }] }
  const now = Date.UTC(2026, 1, 1, 21, 4, 3)
  const ctx = {
    language: 'zh',
    revision: 2,
    can: (key) => key === 'variables.read',
    read: () => ({ chatId: 1 }),
    macroContext: { now, offset: -480, trigger: 'normal', names: { user: 'Lin', char: 'Guide' } },
  }
  const values = {
    chat: { score: '4', bag: '{"x":{"y":"west"}}', blank: '' },
    global: { score: 9 },
    world: { score: 10 },
    character: { secret: 'private' },
    message: { state: 1 },
  }
  const variables = new VariableTurn(
    {
      entries: Object.entries(values.chat).map(([name, value]) => ({ characterId: null, name, value })),
      tools: false,
      macros: false,
    },
    readScope(false, (s) => values[s]),
  ).speaker(null)
  const read = []
  const render = (src) =>
    substitute(src, ctx, state, ({ type }) => {
      read.push(type)
      return values[type]
    })
  const input =
    '{{if .score > 2}}{{upper::{{getpath::bag::x::y}}}}-{{.score}}{{/if}} {{.blank ?? fallback}}/{{.blank || fallback}}/{{hasvar::score}}'
  assert.equal(render(input), expandTemplate(input, {}, undefined, undefined, { variables }))
  assert.equal(render('{{lastMessage}}/{{lastMessageId}}/{{allChatRange}}'), 'Hello {{char}}/2/0-2')
  assert.equal(
    render('{{datetimeformat::YYYY-MM-DD HH:mm:ss Z}} / {{isoDate}}'),
    '2026-02-02 05:04:03 +08:00 / 2026-02-02',
  )
  const denied =
    '{{$score}} {{getworldvar::score}} {{getprivate::secret}} {{.score++}} {{setvar::score::99}} {{getmessagevar::state}} {{unknown}}'
  assert.equal(render(denied), denied)
  assert.deepEqual(read, ['chat'])
  ctx.can = () => true
  assert.equal(
    render('{{$score}} {{getworldvar::score}} {{getprivate::secret}} {{getmessagevar::state}}'),
    '9 10 private {{getmessagevar::state}}',
  )
  assert.equal(values.chat.score, '4')
  assert.throws(() => render('{{space::999999}}'), { code: 'PROMPT_EXPANSION_TOO_LARGE' })
})

test('The current speaker in a group callback follows each planned reply and is cleared afterwards', async (t) => {
  const calls = []
  const { page, post, base } = await fixture(t, async (req, res) => {
    let body = ''
    for await (const part of req.setEncoding('utf8')) body += part
    calls.push(JSON.parse(body))
    const event = {
      choices: [{ index: 0, delta: { role: 'assistant', content: `Reply ${calls.length}` }, finish_reason: 'stop' }],
    }
    res
      .writeHead(200, { 'content-type': 'text/event-stream' })
      .end(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`)
  })
  const script = `
   window.values=[]
   eventOn(tavern_events.WORLDINFO_SCAN_DONE,()=>{
     values.push([NoBot.getContext().characterId,NoBot.getContext().name2,substitudeMacros('{{char}}/{{user}}/{{groupNotMuted}}/{{notChar}}/{{lastGenerationType}}/{{if .score >= 2}}Yes{{else}}No{{/if}}')])
   })
   eventOn(tavern_events.CHAT_COMPLETION_PROMPT_READY,({chat})=>{
     const name=substitudeMacros('{{char}}')
     values.push(name)
     chat.findLast(m=>m.role==='user').content+=' Seen by '+name
   })
   document.body.append(Object.assign(document.createElement('span'),{id:'loaded'}))`
  const preset = await post('/prompt-presets/import', {
    source: {
      name: 'Roles',
      main_prompt: 'Speaker {{char}}',
      extensions: { tavern_helper: { scripts: [{ type: 'script', name: 'Sample', enabled: true, content: script }] } },
    },
  })
  const actors = []
  for (const name of ['North', 'South']) actors.push((await post('/characters', { name })).id)
  const player = await post('/characters', { name: 'Lin' })
  const chat = await post('/worlds/1/chats', {
    roster: { actors, player: player.id, muted: [] },
    options: { mode: 'all', model: 'compatible/test', promptPreset: preset.id },
    history: JSON.stringify({ is_user: true, name: 'Lin', mes: 'Begin' }),
  })
  await post(
    `/worlds/1/chats/${chat.id}/variables`,
    { revision: chat.revision, change: { name: 'score', value: '2', characterId: null } },
    'PUT',
  )
  await page.goto(base)
  const button = (name) => page.getByRole('button', { name, exact: true })
  await button('插件').click()
  await page.getByRole('checkbox', { name: '原生预设脚本' }).click()
  const handle = page.frameLocator('iframe[title="NoBot Scripts"]').locator('#loaded')
  await handle.waitFor({ state: 'attached' })
  await button('插件').click()
  await page.locator('textarea.draft').fill('Current')
  await button('发送').click()
  await page.locator('article[data-id] .prose').getByText('Reply 2', { exact: true }).waitFor()
  assert.equal(calls.length, 2)
  assert.deepEqual(await handle.evaluate(() => window.values), [
    [0, 'North', 'North/Lin/North, South/South, Lin/normal/Yes'],
    'North',
    [1, 'South', 'South/Lin/North, South/North, Lin/normal/Yes'],
    'South',
  ])
  assert.equal(await handle.evaluate(() => NoBot.getContext().characterId), undefined)
  for (const [index, name] of ['North', 'South'].entries())
    assert.ok(JSON.stringify(calls[index].messages).includes(`Seen by ${name}`))
  const data = await (await apiFetch(`${base}/api/resume`)).json()
  assert.equal(data.chat.messages[1].content, 'Current')
})
