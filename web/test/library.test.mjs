import assert from 'node:assert/strict'
import { test } from 'node:test'
import { apiFetch, fixture } from './fixture.mjs'

test('An imported character keeps its chat name and portrait local when reused in a new world', async (t) => {
  const { page, base } = await fixture(t)
  const nav = (name) => page.locator('nav').getByRole('button', { name, exact: true }).click()
  const panel = page.locator('aside.panel')
  const click = (name) => panel.getByRole('button', { name, exact: true }).click()
  async function openHistory() {
    await page.getByRole('button', { name: '会话菜单' }).click()
    await page.getByRole('button', { name: '历史会话' }).click()
  }
  const current = async () => (await (await apiFetch(`${base}/api/resume`)).json()).chat
  const greeting = page.locator('#chat .spoken').filter({ hasText: 'Hello' })
  const portrait = page.locator('#chat .avatar img')
  const card = { spec: 'chara_card_v2', spec_version: '2.0', data: { name: 'Reader', first_mes: '「Hello」' } }
  await page.goto(base)
  await nav('角色管理')
  await panel.getByLabel('选择角色卡文件').setInputFiles({
    name: 'reader.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(card)),
  })
  await click('新对话 · Reader')
  await greeting.waitFor()
  await nav('角色管理')
  await click('编辑资料 · Reader')
  await panel.getByLabel('编辑范围').selectOption('chat')
  await panel.getByLabel('姓名', { exact: true }).fill('Library Reader')
  await panel.locator('input[name=avatar]').setInputFiles({
    name: 'image.png',
    mimeType: 'image/png',
    buffer: Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    ),
  })
  await click('保存修改')
  await portrait.waitFor()
  const first = await current()
  assert.equal(first.members[0].data.name, 'Library Reader')
  assert.equal(first.messages[0].speakerName, 'Reader')

  await openHistory()
  await panel.getByText('新建世界', { exact: true }).click()
  await panel.getByLabel('世界名称').fill('Library')
  await click('创建世界')
  await page.getByRole('button', { name: '选择或创建角色' }).click()
  await panel.getByText('从角色库加入当前世界').click()
  await panel.locator('.list-item').filter({ hasText: 'Reader' }).click()
  await click('新对话 · Reader')
  await greeting.waitFor()
  const next = await current()
  assert.notEqual(next.cursor.worldId, first.cursor.worldId)
  assert.equal(next.members[0].characterId, first.members[0].characterId)
  assert.equal(next.options.title, 'Reader')
  assert.equal(next.members[0].data.avatar, null)
  assert.equal(await portrait.count(), 0)

  await openHistory()
  await panel.getByLabel('当前世界').selectOption(String(first.cursor.worldId))
  await portrait.waitFor()
  assert.equal((await current()).cursor.id, first.cursor.id)
})
