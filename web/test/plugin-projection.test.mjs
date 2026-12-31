import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { apiFetch, fixture } from './fixture.mjs'

const source = `<button>Store</button><output></output><script>
NoBot.display([{name:'options',kind:'choices',title:'Options'},{name:'summary',kind:'fold',title:'Summary',depth:1}])
NoBot.onState(async ({mode})=>{
 if(mode!=='live'||window.started)return
 window.started=true
 const values=await NoBot.device({op:'load',script:'7'.repeat(64)})
 const out=document.querySelector('output')
 out.textContent=values.length?'restored':'ready'
 document.querySelector('button').onclick=async()=>{
   await NoBot.device({op:'set',name:'night',value:'yes'})
   await NoBot.data('variables.write',[{name:'topic',value:'meeting'}])
   const {result}=await NoBot.data('variables.read')
   if(result.some(v=>v.name==='topic'&&v.value==='meeting'))out.textContent='saved'
 }
 NoBot.prepare(({previous,text})=>({text:'REQUEST_ONLY',previous:{...previous,text:previous.text+' ADVICE '+text}}))
})
</script>`

async function prepare(root) {
  const path = join(root, 'tavern-bridge')
  await mkdir(path)
  await writeFile(
    join(path, 'manifest.json'),
    JSON.stringify({ id: 'tavern-bridge', apiVersion: 1, name: 'Bridge', version: '1' }),
  )
  const panel = {
    title: 'Panel',
    html: source,
    filters: ['dialogue', 'display'],
    permissions: ['messages.read', 'variables.read', 'variables.write'],
  }
  await writeFile(join(path, 'index.mjs'), `export function activate({panel}) {panel(${JSON.stringify(panel)})}`)
}

test('Direct bridge controls change only the model projection, with device state surviving a fresh frame', async (t) => {
  const calls = []
  const { base, page, post } = await fixture(
    t,
    async (req, res) => {
      let body = ''
      for await (const block of req) body += block
      calls.push(JSON.parse(body).messages)
      const chunk = {
        id: 'a',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'test',
        choices: [{ index: 0, delta: { role: 'assistant', content: 'Done' }, finish_reason: 'stop' }],
      }
      res
        .writeHead(200, { 'Content-Type': 'text/event-stream' })
        .end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`)
    },
    prepare,
  )
  const greeting = 'Hello <summary>Plot</summary>\n<options>\n>选项一：Walk\n>选项二：Stay\n</options>'
  const actor = await post('/characters', { name: 'Guide', greeting })
  const chat = await post('/worlds/1/chats', {
    roster: { actors: [actor.id], muted: [] },
    options: { model: 'compatible/test' },
  })
  const path = `/worlds/1/chats/${chat.id}`
  await post('/plugins/tavern-bridge', { revision: 0, enabled: true, values: {} }, 'PUT')
  await page.goto(base)
  const button = (name, scope = page) => scope.getByRole('button', { name, exact: true })
  const frame = page.frameLocator('.live-plugins iframe')
  async function open() {
    await button('插件', page.locator('nav')).click()
    await button('在聊天中运行').click()
    assert.equal(await page.getByRole('dialog').count(), 0)
  }
  await open()
  await frame.getByText('ready').waitFor()
  await button('Store', frame).click()
  await frame.getByText('saved').waitFor()
  assert.equal(await page.getByRole('dialog').count(), 0)
  const draft = page.getByLabel('消息草稿')
  await draft.fill('Original')
  await button('Walk').click()
  assert.equal(await draft.inputValue(), 'Original\nWalk')
  assert.equal(calls.length, 0)
  const summary = page.getByText('Summary', { exact: true })
  const plot = page.locator('.message-fold p')
  assert.equal(await plot.count(), 0)
  await summary.click()
  await plot.waitFor()
  assert.equal(await plot.innerText(), 'Plot')
  await summary.click()
  await plot.waitFor({ state: 'hidden' })
  assert.equal(await plot.count(), 1)
  await button('写作工具').click()
  const response = page.waitForResponse('**/prompt-preview')
  await button('预览提示词').click()
  const preview = await (await response).json()
  assert.equal(preview.messages.at(-1).content, 'REQUEST_ONLY')
  assert.match(preview.messages.at(-2).content, /ADVICE Original\nWalk/)
  await button('关闭', page.getByRole('dialog')).click()
  await button('发送').click()
  await page.locator('article').getByText('Done', { exact: true }).waitFor()
  assert.deepEqual(
    calls[0].map((m) => m.content),
    preview.messages.map((m) => m.content),
  )
  const read = async () => (await (await apiFetch(`${base}/api${path}`)).json()).messages.map((m) => m.content)
  assert.deepEqual(await read(), [greeting, 'Original\nWalk', 'Done'])
  await page.locator('.message-fold').waitFor({ state: 'detached' })
  await button('Walk').waitFor()
  await button('结束运行').click()
  await button('Walk').waitFor({ state: 'detached' })
  await open()
  await frame.getByText('restored').waitFor()
  await button('结束运行').click()
  await draft.fill('Normal')
  await button('发送').click()
  await page.locator('article').getByText('Done', { exact: true }).nth(1).waitFor()
  assert.equal(calls[1].at(-1).content, 'Normal')
})

test('Revoked or expired grants stop even unchanged text from reaching a dialogue filter', async (t) => {
  const { base, page, post } = await fixture(t, undefined, prepare)
  const actor = await post('/characters', { name: 'A', greeting: 'Start' })
  await post('/worlds/1/chats', { roster: { actors: [actor.id], muted: [] }, options: { model: 'compatible/test' } })
  await post('/plugins/tavern-bridge', { revision: 0, enabled: true, values: {} }, 'PUT')
  const btn = (name, scope = page) => scope.getByRole('button', { name, exact: true })
  await page.goto(base)
  await btn('插件', page.locator('nav')).click()
  await btn('在聊天中运行').click()
  const frame = page.frameLocator('.live-plugins iframe')
  await frame.getByText('ready').waitFor()
  const grant = page.waitForResponse((r) => r.url().endsWith('/grants') && r.request().method() === 'POST')
  await frame.locator('body').evaluate(async () => {
    NoBot.prepare((value) => {
      document.querySelector('output').textContent = 'received'
      return value
    })
    await NoBot.data('messages.read')
  })
  const response = await grant
  const { token } = await response.json()
  const tab = await response.request().headerValue('x-nobot-tab')
  assert.ok(tab)
  const revoke = (id) =>
    apiFetch(response.url(), {
      method: 'DELETE',
      headers: { 'X-NoBot': '1', 'Content-Type': 'application/json', 'X-NoBot-Tab': id },
      body: JSON.stringify({ token }),
    })
  assert.equal((await revoke('0'.repeat(32))).status, 400)
  assert.equal((await revoke(tab)).status, 200)
  await page.getByLabel('消息草稿', { exact: true }).fill('must stay in the editor')
  const denied = page.waitForResponse((r) => r.url().endsWith('/dialogue'))
  await btn('写作工具').click()
  await btn('预览提示词').click()
  assert.equal((await denied).status(), 400)
  await page.getByText('插件未获授权或授权已过期。', { exact: true }).waitFor()
  assert.equal(await frame.locator('output').innerText(), 'ready')
})

test('A history-aware panel can filter a swipe without changing the branch or exposing a new user turn', async (t) => {
  const requests = []
  const { base, page, post } = await fixture(
    t,
    async (req, res) => {
      let body = ''
      for await (const chunk of req) body += chunk
      requests.push(JSON.parse(body).messages)
      const chunk = {
        id: 'reply',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'test',
        choices: [{ index: 0, delta: { role: 'assistant', content: 'Another reply' }, finish_reason: 'stop' }],
      }
      res
        .writeHead(200, { 'content-type': 'text/event-stream' })
        .end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`)
    },
    async (root) => {
      const id = 'tavern-bridge'
      const path = join(root, id)
      await mkdir(path)
      await writeFile(
        join(path, 'manifest.json'),
        JSON.stringify({ id, apiVersion: 1, name: 'Projection', version: '1' }),
      )
      const panel = {
        title: 'Projection',
        start: 'preset',
        filters: ['dialogue', 'history'],
        permissions: ['messages.read', 'preset.read'],
        html: `<script>
      NoBot.prepare(async (value,{operation,revision})=>{
        if(operation.type!=='retry'||value.text)throw Error('Unexpected trigger')
        const {result}=await NoBot.data('messages.read',{through:operation.id},revision)
        return {history:[{id:result.messages[0].id,text:null}]}
      })
      NoBot.ready()
      </script>`,
      }
      await writeFile(join(path, 'index.mjs'), `export function activate({panel}){panel(${JSON.stringify(panel)})}`)
    },
  )
  const actor = await post('/characters', { name: 'Guide' })
  const preset = await post('/prompt-presets/import', {
    source: {
      main_prompt: 'Stay in character',
      extensions: { tavern_helper: { scripts: [{ type: 'script', name: 'Read', content: 'example', enabled: true }] } },
    },
  })
  const chat = await post('/worlds/1/chats', {
    roster: { actors: [actor.id], muted: [] },
    options: { model: 'compatible/test', promptPreset: preset.id },
    history: ['First input', 'First reply', 'Next input', 'Current reply']
      .map((mes, i) => JSON.stringify({ name: i % 2 ? 'Guide' : 'User', is_user: i % 2 === 0, mes }))
      .join('\n'),
  })
  await post('/plugins/tavern-bridge', { revision: 0, enabled: true, values: {} }, 'PUT')
  await page.goto(base)
  const button = (name) => page.getByRole('button', { name, exact: true })
  await button('生成新备选').click()
  await page.getByText('Another reply', { exact: true }).waitFor()
  assert.equal(requests.length, 1)
  assert.doesNotMatch(JSON.stringify(requests), /First input|Current reply/)
  assert.match(JSON.stringify(requests), /First reply.*Next input/)
  const read = async () =>
    (await (await apiFetch(`${base}/api/worlds/1/chats/${chat.id}`)).json()).messages.map((m) => m.content)
  assert.deepEqual(await read(), ['First input', 'First reply', 'Next input', 'Another reply'])
  await button('上一版').click()
  await page.getByText('Current reply', { exact: true }).waitFor()
  assert.deepEqual(await read(), ['First input', 'First reply', 'Next input', 'Current reply'])
})
