import assert from 'node:assert/strict'
import { test } from 'node:test'
import { apiFetch, fixture } from './fixture.mjs'

test('Connection, preset and lore choices affect the next prompt in this chat only', { timeout: 45000 }, async (t) => {
  const { page, base, post } = await fixture(t)
  const get = async (path) => (await apiFetch(`${base}/api${path}`)).json()
  await post('/app-settings', { model: 'compatible/test' }, 'PATCH')
  const card = await post('/characters', { name: 'Reader' })
  const create = () =>
    post('/worlds/1/chats', { roster: { actors: [card.id], muted: [] }, options: {}, greeting: null })
  const other = await create()
  const current = await create()
  await page.goto(base)
  const nav = (name) => page.locator('nav').getByRole('button', { name, exact: true }).click()
  let panel = page.locator('aside#link')
  const click = (name) => panel.getByRole('button', { name, exact: true }).click()

  await nav('连接与模型')
  await panel.getByPlaceholder('模型名称').fill('vendor/chat')
  await click('用于本会话')
  await panel.getByText('本会话 · compatible/vendor/chat').waitFor()

  await nav('生成设置')
  panel = page.locator('aside#gen')
  await panel.getByRole('spinbutton', { name: '最大回复' }).fill('768')
  await panel.getByLabel('副本名称').fill('Reading test')
  await click('另存并启用')
  await page.getByText('副本已保存并启用').waitFor()

  await nav('世界书')
  panel = page.locator('aside#lore')
  await click('新建条目')
  await panel.getByLabel('标题').fill('Atlas')
  await panel.getByLabel('条目内容').fill('Unique lore for this chat')
  await panel.getByLabel('常驻上下文').check()
  await click('保存')
  await panel.getByRole('button', { name: /Atlas/ }).waitFor()

  async function preview(id) {
    const path = `/worlds/1/chats/${id}`
    const { cursor } = await get(path)
    return post(`${path}/prompt-preview`, { revision: cursor.revision, operation: { type: 'ask', text: 'next' } })
  }
  const active = await preview(current.id)
  assert.equal(active.model, 'compatible/vendor/chat')
  assert.equal(active.budget.output, 768)
  assert.match(JSON.stringify(active.messages), /Unique lore for this chat/)
  const untouched = await preview(other.id)
  assert.equal(untouched.model, 'compatible/test')
  assert.equal(untouched.preset, 'tavern')
  assert.doesNotMatch(JSON.stringify(untouched.messages), /Unique lore for this chat/)
})
