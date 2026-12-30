import assert from 'node:assert/strict'
import { test } from 'node:test'
import { apiFetch, fixture } from './fixture.mjs'

test('Preview uses dry-run callbacks without announcing a send, activating lore or persisting data', async (t) => {
  const calls = []
  const { page, post, base } = await fixture(t, async (req, res) => {
    let body = ''
    for await (const chunk of req.setEncoding('utf8')) body += chunk
    calls.push(JSON.parse(body))
    const event = { choices: [{ index: 0, delta: { role: 'assistant', content: 'Done' }, finish_reason: 'stop' }] }
    res
      .writeHead(200, { 'content-type': 'text/event-stream' })
      .end(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`)
  })
  const script = `
    window.observed=[]
    let first=true
    injectPrompts([{id:'check',content:'Preview',filter:async()=>{
      if(first){
        first=false
        try{await NoBot.data('variables.write',[{name:'injection',value:'forbidden'}])}
        catch{observed.push(['injection-blocked'])}
        try{await NoBot.device({op:'set',name:'preview',value:'forbidden'})}
        catch{observed.push(['device-blocked'])}
      }
      return false
    }}])
    eventOn(tavern_events.MESSAGE_SENT,i=>observed.push(['sent',i]))
    eventOn(tavern_events.WORLDINFO_SCAN_DONE,({activated,dryRun,entries,budget,state})=>{
      window.scanCheck={ids:[...activated.entries.keys()],position:activated.entries.get('Public.71')?.position,text:activated.text,overflow:budget.overflowed,next:state.next}
      observed.push(['scan',dryRun,entries])
    })
    eventOn(tavern_events.WORLD_INFO_ACTIVATED,items=>observed.push(['active',items]))
    eventOn(tavern_events.CHAT_COMPLETION_PROMPT_READY,async({chat,dryRun,preview})=>{
      observed.push(['prompt',dryRun,preview])
      if(dryRun) {
        try {await NoBot.data('variables.write',[{name:'preview',value:'forbidden'}])}
        catch {observed.push(['blocked'])}
      }
      chat.findLast(m=>m.role==='user').content+=' projected'
    })
    eventOn(tavern_events.CHAT_COMPLETION_SETTINGS_READY,(_,meta)=>observed.push(['settings',meta.dryRun]))
    document.body.append(Object.assign(document.createElement('span'),{id:'loaded'}))`
  const { id } = await post('/prompt-presets/import', {
    source: {
      name: 'Test',
      main_prompt: 'Example',
      extensions: { tavern_helper: { scripts: [{ type: 'script', name: 'Sample', enabled: true, content: script }] } },
    },
  })
  const actor = await post('/characters', { name: 'Guide', greeting: 'Intro' })
  const chat = await post('/worlds/1/chats', {
    roster: { actors: [actor.id], muted: [] },
    options: { model: 'compatible/test', promptPreset: id },
  })
  const book = await post('/worlds/1/books', {
    name: 'Public',
    book: {
      entries: [
        { content: 'Not selected', key: ['absent'], uid: 2 },
        { content: 'Selected', key: ['Current'], uid: 71, position: 0 },
      ],
    },
  })
  await post(`/worlds/1/books/${book.id}/link`, { chat: chat.id, revision: 1, enabled: true }, 'PUT')
  const button = (name) => page.getByRole('button', { name, exact: true })
  await page.goto(base)
  await button('插件').click()
  await page.getByRole('checkbox', { name: '原生预设脚本' }).click()
  const panel = page.frameLocator('iframe[title="NoBot Scripts"]')
  const loaded = panel.locator('#loaded')
  await loaded.waitFor({ state: 'attached' })
  await button('插件').click()
  await loaded.evaluate(() => NoBot.device({ op: 'load', script: 'f'.repeat(64) }))
  const entries = await loaded.evaluate(() => getWorldbook('Public'))
  assert.deepEqual(
    entries.map((e) => e.uid),
    [2, 71],
  )
  const ref = { bookId: book.id, entryId: entries[1].entryId, uid: 71, position: 'before', world: 'Public' }
  assert.equal(entries[1].bookId, book.id)
  await page.locator('textarea.draft').fill('Current')
  await button('写作工具').click()
  const response = page.waitForResponse('**/prompt-preview')
  await button('预览提示词').click()
  const preview = await (await response).json()
  assert.match(JSON.stringify(preview.messages), /Current projected/)
  const history = () => loaded.evaluate(() => window.observed)
  const before = [
    ['injection-blocked'],
    ['device-blocked'],
    ['scan', true, [ref]],
    ['prompt', true, true],
    ['blocked'],
    ['settings', true],
  ]
  assert.deepEqual(await history(), before)
  assert.deepEqual(await loaded.evaluate(() => window.scanCheck), {
    ids: ['Public.71'],
    position: 0,
    text: '',
    overflow: false,
    next: 0,
  })
  const state = await (await apiFetch(`${base}/api/worlds/1/chats/${chat.id}/variables`)).json()
  assert.deepEqual(state.entries, [])
  assert.equal(state.revision, chat.revision)
  assert.equal(calls.length, 0)
  await page.keyboard.press('Escape')
  await loaded.evaluate(() => NoBot.device({ op: 'set', name: 'preview', value: 'permitted' }))
  await button('发送').click()
  await page.locator('article[data-id] .prose').getByText('Done', { exact: true }).waitFor()
  assert.equal(calls.length, 1)
  assert.deepEqual(await history(), [
    ...before,
    ['sent', 1],
    ['scan', false, [ref]],
    ['active', [ref]],
    ['prompt', false, false],
    ['settings', false],
  ])
})
