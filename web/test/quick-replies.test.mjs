import assert from 'node:assert/strict'
import { test } from 'node:test'
import { answer } from './confirmation.mjs'
import { apiFetch, fixture } from './fixture.mjs'

const root = '/quick-reply-sets'
const shared = [
  { label: 'Mood', text: '/setvar mood bright' },
  { label: 'Ask', text: 'Hello {{user}}' },
]
const original = [
  { label: 'Open', text: '/send Hi' },
  { label: 'Mood', text: 'local' },
]
async function open(t, initial = original, seed = true) {
  const { page, base, post } = await fixture(t)
  const get = async (path) => (await apiFetch(`${base}/api${path}`)).json()
  const actor = await post('/characters', { name: 'Guide' })
  const chat = await post('/worlds/1/chats', {
    roster: { actors: [actor.id], muted: [] },
    options: { quickReplies: initial },
  })
  const path = `/worlds/1/chats/${chat.id}`
  const set = seed ? await post(root, { name: 'Daily', replies: shared }) : null
  const writes = []
  page.on('request', (req) => {
    if (req.method() !== 'GET' && /\/(runs|commands)$/.test(req.url())) writes.push(req.url())
  })
  await page.setViewportSize({ width: 375, height: 750 })
  await page.goto(base)
  const button = (name) => page.getByRole('button', { name, exact: true })
  await button('写作工具').click()
  await button('命令与快捷回复').click()
  await button('管理模板').click()
  const lists = page.getByLabel('快捷回复集合', { exact: true })
  const dialog = page.getByRole('dialog', { name: '命令与快捷回复' })
  const current = async () => (await get(path)).options.quickReplies
  return { button, page, dialog, lists, current, set, get, post, writes }
}
test('Selecting a set and resolving merge conflicts only changes the draft until saved', async (t) => {
  const { button, page, dialog, lists, current, set, writes } = await open(t)
  await lists.selectOption(set.id)
  const merge = button('合并到会话')
  await merge.waitFor()
  assert.ok(await merge.isDisabled())
  assert.deepEqual(await current(), original)
  assert.ok(await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth))
  await page.getByLabel('处理同名模板').selectOption('replace')
  await merge.click()
  assert.equal(await dialog.getByLabel('模板名称 1').inputValue(), 'Open')
  assert.equal(await dialog.getByLabel('模板内容 2').inputValue(), shared[0].text)
  assert.equal(await dialog.getByLabel('模板名称 3').inputValue(), 'Ask')
  assert.deepEqual(await current(), original)
  await button('保存快捷回复').click()
  await dialog.waitFor({ state: 'detached' })
  assert.deepEqual(await current(), [original[0], ...shared])
  assert.deepEqual(writes, [])
})
test('Save as, edit, replace and delete sets keep independent copies and never send commands', async (t) => {
  const { button, page, lists, current, get, writes } = await open(t, original, false)
  await button('另存为集合').click()
  await page.getByLabel('集合名称').fill('New')
  await button('保存集合').click()
  await button('删除快捷回复集合').waitFor()
  const [one] = await get(root)
  assert.deepEqual((await get(`${root}/${one.id}`)).replies, original)
  await page.getByLabel('模板内容 1').fill('/send Changed')
  await button('保存集合').click()
  await button('替换会话模板').click()
  await answer(page, '替换会话模板？', '取消')
  assert.deepEqual(await current(), original)
  await button('替换会话模板').click()
  await answer(page, '替换会话模板？', '替换会话模板')
  await lists.selectOption(one.id)
  await button('删除快捷回复集合').click()
  await answer(page, '删除快捷回复集合 · New', '取消')
  assert.equal((await get(root)).length, 1)
  await button('删除快捷回复集合').click()
  await answer(page, '删除快捷回复集合 · New', '永久删除')
  await lists.waitFor()
  assert.deepEqual(await get(root), [])
  assert.deepEqual(await current(), original)
  assert.equal(await page.getByLabel('模板内容 1').inputValue(), '/send Changed')
  assert.deepEqual(writes, [])
})
test('A stale editor preserves the unsaved set and never overwrites a newer copy', async (t) => {
  const { page, button, lists, current, set, post, writes } = await open(t)
  await lists.selectOption(set.id)
  await page.getByLabel('集合名称').fill('My copy')
  await post(`${root}/${set.id}`, { name: 'Newer', revision: set.revision, replies: shared }, 'PUT')
  await button('保存集合').click()
  await page.getByText('集合已被修改或删除，请重新载入后再试。', { exact: true }).waitFor()
  assert.equal(await page.getByLabel('集合名称').inputValue(), 'My copy')
  assert.deepEqual(await current(), original)
  assert.deepEqual(writes, [])
})
