import assert from 'node:assert/strict'
import { test } from 'node:test'
import { apiFetch, fixture } from './fixture.mjs'

test('PNG variant choice precedes saving and opening selection precedes creating a chat', async (t) => {
  const { page, base, post } = await fixture(t)
  const first = await post('/characters', { name: 'North', greeting: 'Welcome', alternateGreetings: ['Lane'] })
  const second = await post('/characters', {
    name: 'South',
    greeting: '.',
    alternateGreetings: ['{{char}} station', '{{char}} bank'],
  })
  const png = async (id) =>
    Buffer.from(await (await apiFetch(`${base}/api/characters/${id}/export?format=png`)).arrayBuffer())
  const a = await png(first.id)
  const b = await png(second.id)
  const chunk = b.indexOf('tEXtchara') - 4
  assert.ok(chunk > 0)
  const file = {
    name: 'two.png',
    mimeType: 'image/png',
    buffer: Buffer.concat([a.subarray(0, -12), b.subarray(chunk)]),
  }
  const list = async () => (await apiFetch(`${base}/api/characters`)).json()
  const resume = async () => (await (await apiFetch(`${base}/api/resume`)).json()).chat
  const click = (name) => page.getByRole('button', { name, exact: true }).click()
  await page.goto(base)
  await page.locator('nav').getByRole('button', { name: '角色管理', exact: true }).click()
  const upload = () => page.getByLabel('选择角色卡文件').setInputFiles(file)
  await upload()
  const variant = page.getByRole('combobox', { name: '角色卡版本' })
  await variant.waitFor()
  assert.equal(await variant.inputValue(), '0')
  assert.equal(await page.locator('.greeting-preview').textContent(), 'Welcome')
  await click('取消')
  assert.equal((await list()).length, 2)
  await upload()
  await variant.selectOption('1')
  assert.equal(await page.locator('.greeting-preview').textContent(), '.')
  await click('导入所选版本')
  await variant.waitFor({ state: 'hidden' })
  const next = (await list()).find((card) => card.id !== first.id && card.id !== second.id)
  assert.equal(next.name, 'South')
  await page.getByRole('button', { name: '新对话 · South' }).first().click()
  const opening = page.getByRole('combobox', { name: '选择开场白' })
  await opening.waitFor()
  assert.equal(await resume(), null)
  await opening.selectOption('2')
  await click('开始对话')
  await page.locator('#chat article').filter({ hasText: 'South bank' }).waitFor()
  assert.equal((await resume()).messages.length, 1)
})

test('Adding a remote card commits a single choice without downloading the source twice', async (t) => {
  const { page, base, post } = await fixture(t)
  const source = 'https://chub.ai/characters/demo/card'
  const ticket = 'a5398f88-daa1-4166-89f0-bafba0b687e3'
  const variants = ['North', 'South'].map((name, index) => ({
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
  const calls = []
  await page.route('**/characters/remote*', async (route) => {
    const req = route.request()
    const option = new URL(req.url()).searchParams.get('variant')
    calls.push(req.postDataJSON())
    if (option === null) return route.fulfill({ json: { variants, ticket } })
    await route.fulfill({ status: 201, json: await post('/characters', { name: variants[Number(option)].name }) })
  })
  await page.goto(base)
  await page.locator('nav').getByRole('button', { name: '角色管理' }).click()
  const panel = page.locator('aside.panel')
  await panel.getByRole('button', { name: '从链接导入角色卡' }).click()
  await panel.getByLabel('角色卡链接或 ID').fill(source)
  await panel.getByRole('button', { name: '下载并导入角色卡' }).click()
  const choice = page.getByRole('dialog', { name: '选择角色卡版本' })
  await choice.getByRole('combobox').selectOption('1')
  await choice.getByRole('button', { name: '导入所选版本' }).click()
  await panel.getByRole('button', { name: '新对话 · South' }).waitFor()
  assert.deepEqual(calls, [{ source }, { ticket }])
})
