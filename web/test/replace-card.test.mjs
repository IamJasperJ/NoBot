import assert from 'node:assert/strict'
import { test } from 'node:test'
import { answer } from './confirmation.mjs'
import { apiFetch, fixture } from './fixture.mjs'

async function editor(t) {
  const { page, base, post } = await fixture(t)
  const actor = await post('/characters', {
    name: 'Original',
    greeting: 'Old greeting',
    extensions: { chub: { full_path: 'characters/demo/character' } },
  })
  const chat = await post('/worlds/1/chats', { roster: { actors: [actor.id], muted: [] }, options: {} })
  const panel = page.locator('aside.panel')
  const open = async () => {
    await page.goto(base)
    await page.locator('nav').getByRole('button', { name: '角色管理', exact: true }).click()
    await panel.getByRole('button', { name: '编辑资料 · Original', exact: true }).click()
    await panel.getByText('从来源更新', { exact: true }).click()
  }
  return { page, base, post, actor, chat, panel, open }
}

test('Card source hints are inert until confirmed and cancellation preserves unsaved edits', async (t) => {
  const { page, actor, panel, open } = await editor(t)
  const calls = []
  const patches = []
  page.on('request', (req) => {
    if (req.method() === 'PATCH') patches.push(req.url())
  })
  await page.route('**/characters/*/remote?*', async (route) => {
    calls.push(route.request())
    await route.fulfill({ json: actor })
  })
  await open()
  const source = panel.getByLabel('角色卡链接或 ID')
  assert.equal(await source.inputValue(), 'https://chub.ai/characters/demo/character')
  const name = panel.getByLabel('姓名', { exact: true })
  await source.fill('https://chub.ai/characters/demo/new')
  await name.fill('Unsaved edit')
  assert.equal(await source.count(), 1)
  assert.equal(await source.inputValue(), 'https://chub.ai/characters/demo/new')
  await source.press('Enter')
  const replace = panel.getByRole('button', { name: '从链接更新' })
  await replace.click()
  const warning = await answer(page, '替换角色卡', '取消')
  assert.match(warning, /未保存的修改/)
  assert.match(warning, /角色 ID/)
  assert.equal(await name.inputValue(), 'Unsaved edit')
  assert.equal(calls.length, 0)
  assert.equal(patches.length, 0)
  await replace.click()
  await answer(page, '替换角色卡', '确认替换')
  await panel.getByRole('button', { name: '编辑资料 · Original' }).waitFor()
  assert.equal(calls.length, 1)
  assert.equal(calls[0].method(), 'POST')
  assert.equal(new URL(calls[0].url()).pathname, `/api/characters/${actor.id}/remote`)
  assert.equal(new URL(calls[0].url()).searchParams.get('updatedAt'), String(actor.updatedAt))
  assert.deepEqual(calls[0].postDataJSON(), { source: 'https://chub.ai/characters/demo/new' })
  assert.equal(patches.length, 0)
})

test('Local replacement waits for the chosen PNG record and preserves the original chat and identity', async (t) => {
  const { page, base, post, actor, chat, panel, open } = await editor(t)
  const other = await post('/characters', { name: 'New name', greeting: 'New greeting' })
  const png = async (id) =>
    Buffer.from(await (await apiFetch(`${base}/api/characters/${id}/export?format=png`)).arrayBuffer())
  const a = await png(actor.id)
  const b = await png(other.id)
  const at = b.indexOf('tEXtchara') - 4
  assert.ok(at > 0)
  const file = {
    name: 'choice.png',
    mimeType: 'image/png',
    buffer: Buffer.concat([a.subarray(0, -12), b.subarray(at)]),
  }
  const current = async () => (await apiFetch(`${base}/api/characters/${actor.id}`)).json()
  await open()
  await panel.getByLabel('选择替换文件').setInputFiles(file)
  await answer(page, '替换角色卡', '确认替换')
  const choice = page.getByRole('dialog', { name: '选择角色卡版本' })
  await choice.getByRole('combobox').selectOption('1')
  assert.equal((await current()).updatedAt, actor.updatedAt)
  await choice.getByRole('button', { name: '导入所选版本' }).click()
  await page.getByRole('status').filter({ hasText: '角色卡已更新' }).waitFor()
  const updated = await current()
  assert.equal(updated.id, actor.id)
  assert.equal(updated.name, 'New name')
  assert.equal(updated.greeting, 'New greeting')
  const state = await (await apiFetch(`${base}/api/resume`)).json()
  assert.equal(state.chat.cursor.id, chat.id)
  assert.equal(state.chat.members[0].characterId, actor.id)
  assert.equal(state.chat.messages[0].content, 'Old greeting')
})

test('Remote selections use only their ticket, and an expired preview preserves unsaved edits', async (t) => {
  const { page, actor, panel, open } = await editor(t)
  const calls = []
  let reads = 0
  const ticket = '9d1fe56e-8b65-4099-822f-0eb399b16487'
  const variants = ['A', 'B'].map((name, index) => ({
    name,
    index,
    version: 2,
    opening: name,
    alternates: 0,
    description: 0,
    notes: 0,
    tags: 0,
    entries: 0,
  }))
  await page.route('**/characters/*/remote?*', async (route) => {
    const req = route.request()
    const query = new URL(req.url()).searchParams
    calls.push({ body: req.postDataJSON(), updatedAt: query.get('updatedAt'), variant: query.get('variant') })
    if (!query.has('variant')) return route.fulfill({ json: { variants, ticket } })
    await route.fulfill({ status: 409, json: { error: 'Preview expired' } })
  })
  await open()
  page.on('request', (r) => {
    if (r.method() === 'GET' && r.url().endsWith(`/api/characters/${actor.id}`)) reads++
  })
  const field = panel.getByLabel('姓名', { exact: true })
  await field.fill('Unsaved edit')
  const click = async () => {
    await panel.getByRole('button', { name: '从链接更新' }).click()
    await answer(page, '替换角色卡', '确认替换')
  }
  await click()
  const choice = page.getByRole('dialog', { name: '选择角色卡版本' })
  await choice.getByRole('combobox').selectOption('1')
  assert.equal(reads, 0)
  await choice.getByRole('button', { name: '导入所选版本' }).click()
  await page.getByText('Preview expired').waitFor()
  await choice.waitFor({ state: 'hidden' })
  assert.equal(await field.inputValue(), 'Unsaved edit')
  const updatedAt = String(actor.updatedAt)
  assert.deepEqual(calls, [
    { body: { source: 'https://chub.ai/characters/demo/character' }, updatedAt, variant: null },
    { body: { ticket }, updatedAt, variant: '1' },
  ])
  await click()
  await choice.getByRole('button', { name: '取消' }).click()
  assert.equal(calls.length, 3)
  assert.equal(await field.inputValue(), 'Unsaved edit')
})

test('A delayed update cannot close another editor or clear its unsaved text', async (t) => {
  const { page, actor, post, panel, open } = await editor(t)
  const other = await post('/characters', { name: 'Neighbor' })
  await post('/worlds/1/chats', { roster: { actors: [actor.id, other.id], muted: [] }, options: {} })
  const { promise, resolve } = Promise.withResolvers()
  await page.route('**/characters/*/remote?*', async (route) => {
    await promise
    await route.fulfill({ json: actor })
  })
  await open()
  await panel.getByRole('button', { name: '从链接更新' }).click()
  const pending = page.waitForRequest('**/characters/*/remote?*')
  await answer(page, '替换角色卡', '确认替换')
  await pending
  await panel.getByRole('button', { name: '查看角色 · Neighbor' }).click()
  const field = panel.getByLabel('姓名', { exact: true })
  await field.fill('Unsaved neighbor')
  resolve()
  await page.getByText('角色卡已更新', { exact: true }).waitFor()
  assert.equal(await field.inputValue(), 'Unsaved neighbor')
})
