import assert from 'node:assert/strict'
import { test } from 'node:test'
import { apiFetch, fixture } from './fixture.mjs'

async function setup(t, script, history) {
  const calls = []
  const app = await fixture(t, async (req, res) => {
    let body = ''
    for await (const part of req.setEncoding('utf8')) body += part
    calls.push(JSON.parse(body))
    const event = { choices: [{ index: 0, delta: { role: 'assistant', content: 'Done' }, finish_reason: 'stop' }] }
    res
      .writeHead(200, { 'content-type': 'text/event-stream' })
      .end(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`)
  })
  const { page, post, base } = app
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
    ...(history && { history, swipes: true }),
  })
  await page.goto(base)
  const panel = page.frameLocator('iframe[title="NoBot Scripts"]')
  const button = (name) => page.getByRole('button', { name, exact: true })
  await button('插件').click()
  assert.equal(await page.locator('iframe[title="NoBot Scripts"]').count(), 0)
  await page.getByRole('checkbox', { name: '原生预设脚本' }).click()
  await panel.locator('#loaded').waitFor({ state: 'attached' })
  await button('插件').click()
  assert.equal(await page.locator('iframe[title="NoBot Scripts"]').getAttribute('data-presentation'), 'floating')
  assert.equal(await page.locator('.live-plugins').count(), 0)
  assert.equal(await page.getByRole('button', { name: '预设脚本', exact: true }).count(), 0)
  const messages = async () =>
    (await (await apiFetch(`${base}/api/worlds/1/chats/${chat.id}`)).json()).messages.map((m) => m.content)
  return { page, calls, button, panel, messages }
}
const loaded = "document.body.append(Object.assign(document.createElement('span'),{id:'loaded'}))"

test('A preset can float its own launcher and popup over scrollable chat without a host panel', async (t) => {
  const history = Array.from({ length: 28 }, (_, i) =>
    JSON.stringify({ name: 'Guide', is_user: false, mes: `Line ${i + 1}\n\nAnother paragraph` }),
  ).join('\n')
  const { page, panel, button } = await setup(
    t,
    `
    const root = document.createElement('div')
    root.style.cssText = 'position:fixed;inset:0;pointer-events:none'
    root.innerHTML = '<div style="position:absolute;top:72px;left:24px">' +
      '<button style="pointer-events:auto;touch-action:none;width:80px;height:44px">Tools</button>' +
      '<div hidden style="position:absolute;top:56px"><button style="pointer-events:auto;width:120px">Action</button></div>' +
      '</div>'
    document.body.append(root)
    const anchor = root.firstElementChild
    const handle = anchor.firstElementChild
    const popup = anchor.lastElementChild
    let origin, moved
    handle.onpointerdown = e => {
      origin = [e.clientX - anchor.offsetLeft, e.clientY - anchor.offsetTop]
      moved = false
      handle.setPointerCapture(e.pointerId)
    }
    handle.onpointermove = e => {
      if (!handle.hasPointerCapture(e.pointerId)) return
      moved = true
      anchor.style.left = e.clientX - origin[0] + 'px'
      anchor.style.top = e.clientY - origin[1] + 'px'
    }
    handle.onclick = () => { if (!moved) popup.hidden = !popup.hidden }
    popup.firstElementChild.onclick = () => {
      handle.textContent = 'Applied'
      popup.hidden = true
    }
    ${loaded}`,
    history,
  )
  const handle = panel.getByRole('button', { name: 'Tools' })
  const action = panel.getByRole('button', { name: 'Action' })
  await handle.waitFor()
  const box = await handle.boundingBox()
  const x = box.x + box.width / 2
  const y = box.y + box.height / 2
  const hit = (x, y, floating) =>
    page.waitForFunction(
      ({ x, y, floating }) => document.elementFromPoint(x, y) instanceof HTMLIFrameElement === floating,
      { x, y, floating },
    )
  await hit(x, y, true)
  await page.mouse.move(x, y)
  await page.mouse.down()
  await page.mouse.move(x + 120, y + 64, { steps: 12 })
  await page.mouse.up()
  await hit(x, y, false)
  await hit(x + 120, y + 64, true)
  await handle.click()
  await action.waitFor()
  const popup = await action.boundingBox()
  await hit(popup.x + 12, popup.y + 12, true)
  await action.click()
  await panel.getByRole('button', { name: 'Applied' }).waitFor()
  await hit(popup.x + 12, popup.y + 12, false)
  const chat = page.locator('#chat')
  await page.waitForFunction(() => document.getElementById('chat').scrollTop > 0)
  const before = await chat.evaluate((el) => el.scrollTop)
  const viewport = await chat.boundingBox()
  await page.mouse.move(viewport.x + viewport.width * 0.75, viewport.y + viewport.height / 2)
  await page.mouse.wheel(0, -360)
  await page.waitForFunction((position) => document.getElementById('chat').scrollTop < position, before)
  const draft = page.getByLabel('消息草稿', { exact: true })
  await draft.click()
  await page.keyboard.type('hello')
  assert.equal(await draft.inputValue(), 'hello')
  await button('插件').click()
  await page.getByRole('checkbox', { name: '原生预设脚本' }).click()
  await page.locator('iframe[title="NoBot Scripts"]').waitFor({ state: 'detached' })
  assert.equal(await draft.inputValue(), 'hello')
})

test('Native scripts run without a Bridge and receive synchronous snapshots and ordered write receipts', async (t) => {
  const { page, panel, messages } = await setup(
    t,
    `
    window.assertions=[
      typeof SillyTavern,
      NoBot.getChatMessages===TavernHelper.getChatMessages,
      getChatMessages(-1)[0].message,
      getLoadedPresetName(),
      getPreset('in_use').prompts.some(p=>p.id==='main'),
      replaceVariables({hero:{hp:2}}, {type:'chat'})===undefined,
      updateVariablesWith(v=>{v.hero.hp++;return v},{type:'chat'}).hero.hp,
      getVariables({type:'chat'}).hero.hp,
    ]
    ${loaded}`,
  )
  assert.equal(await page.evaluate(() => typeof window.TavernHelper), 'undefined')
  const result = await panel.locator('body').evaluate(async () => {
    await NoBot.flush()
    const v = getVariables({ type: 'chat' })
    v.hero.hp = 777
    const body = getChatMessages('0-{{lastMessageId}}')
    const denied = () => {
      try {
        getVariables({ type: 'global' })
        return false
      } catch {
        return true
      }
    }
    const out = [...window.assertions, getVariables({ type: 'chat' }).hero.hp, denied(), body.length]
    await setChatMessages([{ message_id: 0, message: 'Edited' }])
    await createChatMessages([{ role: 'user', message: 'Next' }])
    return [...out, getChatMessages(-1)[0].message]
  })
  assert.deepEqual(result, ['undefined', true, 'Intro', 'Test', true, true, 3, 3, 3, true, 1, 'Next'])
  assert.deepEqual(await messages(), ['Edited', 'Next'])
})

test('Native preset script alters only outgoing text and the temporary injection survives preview', async (t) => {
  const { page, button, calls, messages } = await setup(
    t,
    `
    injectPrompts([{id:'note',position:'in_chat',role:'system',depth:0,content:'Only once'}],{once:true})
    eventOn(tavern_events.CHAT_COMPLETION_PROMPT_READY,({chat})=>{
      const row=chat.findLast(m=>m.role==='user')
      row.content+=' projected'
    })
    ${loaded}`,
  )
  const draft = page.locator('textarea.draft')
  await draft.fill('Current')
  await button('写作工具').click()
  const response = page.waitForResponse('**/prompt-preview')
  await button('预览提示词').click()
  const preview = await (await response).json()
  assert.match(JSON.stringify(preview.messages), /Only once/)
  assert.equal(calls.length, 0)
  await page.keyboard.press('Escape')
  await button('发送').click()
  await page.locator('article[data-id] .prose').getByText('Done', { exact: true }).waitFor()
  assert.equal(calls.length, 1)
  assert.match(JSON.stringify(calls[0].messages), /Current projected/)
  assert.match(JSON.stringify(calls[0].messages), /Only once/)
  assert.deepEqual(await messages(), ['Intro', 'Current', 'Done'])
  await draft.fill('Again')
  await button('发送').click()
  await page.locator('article[data-id] .prose').getByText('Done', { exact: true }).nth(1).waitFor()
  assert.equal(calls.length, 2)
  assert.doesNotMatch(JSON.stringify(calls[1].messages), /Only once/)
})

test('A long public chat loads older message bodies explicitly while preserving absolute offsets', async (t) => {
  const history = Array.from({ length: 301 }, (_, i) =>
    JSON.stringify({ name: 'Guide', mes: `row ${i}`, is_user: false }),
  ).join('\n')
  const { panel } = await setup(t, loaded, history)
  const result = await panel.locator('body').evaluate(async () => {
    let limited = false
    try {
      getChatMessages(0)
    } catch (e) {
      limited = e instanceof RangeError
    }
    await NoBot.prefetchMessages(0)
    return [
      limited,
      getChatMessages(0)[0].message,
      getChatMessages(-1)[0].message_id,
      getChatMessages('0-{{lastMessageId}}').length,
    ]
  })
  assert.deepEqual(result, [true, 'row 0', 300, 301])
})

test('A new runner grant controls the alternate texts and is revoked without reloading the site', async (t) => {
  const raw = [
    { is_user: true, name: 'User', mes: 'Hello' },
    { is_user: false, name: 'Guide', mes: 'Two', swipe_id: 1, swipes: ['One', 'Two'] },
  ]
    .map((v) => JSON.stringify(v))
    .join('\n')
  const { panel, button, page, messages } = await setup(
    t,
    `
 const out= document.createElement('div')
 out.id='access'
 try { out.textContent=getChatMessages(-1,{include_swipes:true})[0].swipes.join(',') }
 catch(error) {out.textContent='denied'}
 document.body.append(out)
 ${loaded}`,
    raw,
  )
  const status = async (s) => panel.getByText(s, { exact: true }).waitFor({ state: 'attached', timeout: 18000 })
  await status('denied')
  await button('插件').click()
  await page.getByText('附加权限', { exact: true }).click()
  const checkbox = page.getByRole('checkbox', { name: '读取和选择其他备选回复' })
  await checkbox.click()
  await status('One,Two')
  await panel.locator('body').evaluate(async () => await setChatMessages([{ message_id: -1, swipe_id: 0 }]))
  assert.deepEqual(await messages(), ['Hello', 'One'])
  await checkbox.click()
  await status('denied')
})

test('Hidden rows retain their positions through paging and grant changes without exposing content or branch events', async (t) => {
  const history = Array.from({ length: 301 }, (_, i) =>
    JSON.stringify({
      role: 'assistant',
      is_user: false,
      name: i === 1 ? 'Hidden byline' : 'Guide',
      mes: `text ${i}`,
      is_system: [1, 43, 299, 300].includes(i),
    }),
  ).join('\n')
  const { panel } = await setup(
    t,
    `
 window.notifications=[]
 for(const event of [tavern_events.MESSAGE_SWIPED,tavern_events.MESSAGE_DELETED])eventOn(event,id=>notifications.push([event,id]))
 ${loaded}`,
    history,
  )
  const result = await panel.locator('body').evaluate(async () => {
    await NoBot.prefetchMessages(0)
    const before = getChatMessages('0--1')
    const hidden = before.filter((m) => m.is_hidden)
    const count = getLastMessageId()
    const current = NoBot.getContext().chat
    const check = {
      count,
      hidden: hidden.map((m) => m.message_id),
      last: current.at(-1).mes,
      str: NoBot.substitudeMacros('{{lastMessageId}}/{{allChatRange}}/{{lastMessage}}'),
      older: before[42].message,
      hiddenIsBlank: hidden.every(
        (m) =>
          m.name === '' &&
          m.message === '' &&
          Object.keys(m.data).length === 0 &&
          current[m.message_id].id === undefined,
      ),
    }
    await setChatMessages([{ message_id: 297, is_hidden: true }])
    return {
      ...check,
      after: getChatMessages(298)[0].message,
      events: window.notifications,
      afterLast: getLastMessageId(),
    }
  })
  assert.deepEqual(result, {
    count: 300,
    hidden: [1, 43, 299, 300],
    last: '',
    str: '300/0-300/text 298',
    older: 'text 42',
    hiddenIsBlank: true,
    after: 'text 298',
    events: [],
    afterLast: 300,
  })
})
