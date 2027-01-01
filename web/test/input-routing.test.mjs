import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { fixture } from './fixture.mjs'

async function install(root) {
  const dir = join(root, 'art')
  await mkdir(dir)
  await writeFile(
    join(dir, 'manifest.json'),
    JSON.stringify({
      apiVersion: 1,
      id: 'art',
      name: 'Art',
      version: '1',
      settings: [{ type: 'boolean', key: 'enabledTrigger', default: false, label: 'Listen' }],
      actions: [
        {
          id: 'draw',
          label: 'Art',
          placement: 'chat',
          input: { label: 'Paint', images: true, intercept: { enabledTrigger: true } },
        },
      ],
    }),
  )
  await writeFile(
    join(dir, 'index.mjs'),
    `export function activate({imageInput,action}) {
    imageInput('draw',({stage,text})=>stage==='trigger'?{kind:'message',text:'Matched by plugin'}:null)
    action('draw',()=> 'none')
  }`,
  )
}
async function init(t) {
  const ctx = await fixture(t, undefined, install)
  const { post, page } = ctx
  await post('/plugins/art', { revision: 0, enabled: true, values: { enabledTrigger: true } }, 'PUT')
  await post('/worlds/1/chats', { roster: { actors: [], muted: [] }, options: { model: 'compatible/demo' } })
  const draft = page.getByLabel('消息草稿')
  const send = page.getByRole('button', { name: '发送', exact: true })
  return { ...ctx, draft, send }
}

test('The first submission waits for discovery before deciding whether to send to chat', async (t) => {
  const { page, base, send, draft } = await init(t)
  const gate = Promise.withResolvers()
  const calls = []
  page.on('request', (r) => {
    if (/\/(runs|trigger)$/.test(r.url())) calls.push(r.url().split('/').at(-1))
  })
  await page.route('**/api/plugins', async (r) => {
    await gate.promise
    await r.continue()
  })
  await page.goto(base)
  await draft.fill('draw')
  await send.click()
  await page.getByText('正在等待插件…').waitFor()
  gate.resolve()
  await page.getByText('Matched by plugin').waitFor()
  assert.deepEqual(calls, ['trigger'])
})

test('Editing during a trigger supersedes the unfinished recognition and submits only the current intent', async (t) => {
  const { page, base, send, draft } = await init(t)
  const hold = Promise.withResolvers(),
    entered = Promise.withResolvers(),
    calls = []
  await page.route('**/trigger', async (r) => {
    calls.push(r.request().postDataJSON().trigger.text)
    if (calls.length === 1) {
      entered.resolve()
      await hold.promise
    }
    await r.continue()
  })
  await page.goto(base)
  await draft.fill('first')
  await send.click()
  await entered.promise
  await draft.fill('second')
  await send.click()
  await page.getByText('Matched by plugin').waitFor()
  hold.resolve()
  assert.deepEqual(calls, ['first', 'second'])
  assert.equal(await draft.inputValue(), 'second')
})

test('Disabling a plugin in another tab invalidates the routing decision without touching the chat', async (t) => {
  const { page, base, post, draft, send } = await init(t)
  await page.goto(base)
  await page.getByRole('button', { name: '添加图片', exact: true }).waitFor()
  const catalogue = page.waitForResponse('**/api/plugins')
  await post('/plugins/art', { enabled: false, revision: 1, values: {} }, 'PUT')
  await catalogue
  await draft.fill('ordinary')
  const next = page.waitForRequest((r) => /\/(runs|trigger)$/.test(r.url()))
  await send.click()
  assert.ok((await next).url().endsWith('/runs'))
})
