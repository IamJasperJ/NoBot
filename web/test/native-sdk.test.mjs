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
  assert.equal(await page.locator('.live-plugins iframe').count(), 0)
  await page.getByRole('checkbox', { name: '原生预设脚本' }).click()
  await panel.locator('#loaded').waitFor({ state: 'attached' })
  await button('插件').click()
  const messages = async () =>
    (await (await apiFetch(`${base}/api/worlds/1/chats/${chat.id}`)).json()).messages.map((m) => m.content)
  return { page, calls, button, panel, messages }
}
const loaded = "document.body.append(Object.assign(document.createElement('span'),{id:'loaded'}))"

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
