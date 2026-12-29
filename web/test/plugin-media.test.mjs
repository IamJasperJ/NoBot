import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { apiFetch, fixture } from './fixture.mjs'

const pixel = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='

async function prepare(root) {
  const dir = join(root, 'sketch')
  const input = { label: '画面描述', description: '确认后开始绘制。', submit: '开始绘制' }
  const manifest = {
    id: 'sketch',
    name: '速写',
    version: '1.0',
    apiVersion: 1,
    actions: [
      { id: 'scene', label: '绘制场景', placement: 'chat', input, timeoutMs: 600000 },
      { id: 'line', label: '绘制插图', placement: 'message', input, timeoutMs: 600000 },
    ],
  }
  await mkdir(dir)
  await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest))
  await writeFile(
    join(dir, 'index.mjs'),
    `export function activate({ action, saveImage }) {
      function draw({ input, message }) {
        if (input === 'failure') throw new Error('Private provider detail')
        const image = saveImage(new Uint8Array(Buffer.from('${pixel}', 'base64')))
        return { text: (message?.content ?? 'Scene') + ' / ' + input, images: [image] }
      }
      action('line', draw)
      action('scene', draw)
    }`,
  )
}

async function setup(t) {
  const { page, base, post } = await fixture(t, undefined, prepare)
  await post('/plugins/sketch', { revision: 0, enabled: true, values: {} }, 'PUT')
  const actor = await post('/characters', { name: 'Guide' })
  const chat = await post('/worlds/1/chats', {
    roster: { actors: [actor.id], muted: [] },
    options: {},
    history: ['Green fields', 'Blue sky']
      .map((mes) => JSON.stringify({ name: actor.name, is_user: false, mes }))
      .join('\n'),
  })
  const path = `/api/worlds/1/chats/${chat.id}`
  const read = async () => (await apiFetch(base + path)).json()
  const before = await read()
  const actions = []
  const writes = []
  page.on('request', (req) => {
    if (req.method() === 'GET') return
    const url = new URL(req.url()).pathname
    if (url.startsWith(`${path}/plugin-actions/sketch/`)) actions.push([url.split('/').at(-1), req.postDataJSON()])
    else if (url.startsWith(path)) writes.push(url)
  })
  await page.goto(base)
  const draft = page.getByLabel('消息草稿')
  await draft.fill('Unsaved text')
  const button = (name, scope = page) => scope.getByRole('button', { name, exact: true })
  async function open(message = false) {
    const title = message ? '绘制插图 · 速写' : '绘制场景 · 速写'
    const line = page.locator('article[data-id]').filter({ hasText: 'Green fields' })
    await (message ? button('消息操作', line) : button('会话菜单')).click()
    await button(title).click()
    const dialog = page.getByRole('dialog', { name: title, exact: true })
    const field = dialog.getByRole('textbox', { name: '画面描述' })
    await field.waitFor()
    return { dialog, field, submit: button('开始绘制', dialog), close: button('关闭', dialog) }
  }
  async function unchanged() {
    const after = await read()
    assert.deepEqual(after.cursor, before.cursor)
    assert.deepEqual(after.messages, before.messages)
    assert.deepEqual(writes, [])
    assert.equal(await draft.inputValue(), 'Unsaved text')
  }
  return { page, base, before, actions, open, unchanged }
}

test('Message image actions confirm edited text once and expose the saved local image without writing a turn', async (t) => {
  const { page, base, before, actions, open, unchanged } = await setup(t)
  const { dialog, field, submit, close } = await open(true)
  assert.equal(await field.inputValue(), 'Green fields')
  await field.fill('A small windmill')
  assert.deepEqual(actions, [])
  const gate = Promise.withResolvers()
  await page.route('**/plugin-actions/sketch/line', async (route) => {
    await gate.promise
    await route.continue()
  })
  try {
    const pending = page.waitForRequest('**/plugin-actions/sketch/line')
    await submit.evaluate((button) => {
      button.click()
      button.click()
    })
    await pending
  } finally {
    gate.resolve()
  }
  await dialog.getByText('Green fields / A small windmill', { exact: true }).waitFor()
  const image = dialog.locator('img')
  await image.waitFor()
  await image.evaluate((img) => img.decode())
  const url = await image.getAttribute('src')
  assert.match(url, /^\/api\/images\/[a-f0-9]{64}$/)
  assert.equal(await dialog.locator('a[download]').getAttribute('href'), url)
  const file = await apiFetch(base + url)
  assert.equal(file.headers.get('content-type'), 'image/png')
  assert.deepEqual(Buffer.from(await file.arrayBuffer()), Buffer.from(pixel, 'base64'))
  await close.click()
  assert.deepEqual(actions, [
    ['line', { revision: before.cursor.revision, messageId: before.messages[0].id, input: 'A small windmill' }],
  ])
  await unchanged()
})

test('Chat image actions start blank, cancel without running and keep drafts and history intact on failure', async (t) => {
  const { page, before, actions, open, unchanged } = await setup(t)
  const cancelled = await open()
  assert.equal(await cancelled.field.inputValue(), '')
  await cancelled.field.fill('Clouds')
  await cancelled.close.click()
  assert.deepEqual(actions, [])
  const { field, submit } = await open()
  assert.equal(await field.inputValue(), '')
  await field.fill('failure')
  const response = page.waitForResponse('**/plugin-actions/sketch/scene')
  await submit.click()
  assert.equal((await response).ok(), false)
  await page.getByText('插件动作执行失败。', { exact: true }).waitFor()
  assert.equal(await page.getByText('Private provider detail').count(), 0)
  assert.deepEqual(actions, [['scene', { revision: before.cursor.revision, input: 'failure' }]])
  await unchanged()
})
