import assert from 'node:assert/strict'
import { test } from 'node:test'
import { strToU8, zipSync } from 'fflate'
import { answer } from './confirmation.mjs'
import { apiFetch, fixture } from './fixture.mjs'

async function setup(t) {
  const { page, base, post } = await fixture(t)
  const persona = await post('/characters', { name: 'Reader', tags: ['Local'] })
  const actor = await post('/characters', { name: 'Writer', greeting: 'Hi {{user}}', tags: ['Story'] })
  const panel = page.locator('aside.panel')
  const button = (name) => panel.getByRole('button', { name, exact: true })
  const manage = async () => {
    await button('编辑资料 · Writer').click()
    await panel.getByText('角色卡管理', { exact: true }).click()
  }
  await page.goto(base)
  await page.locator('nav').getByRole('button', { name: '角色管理', exact: true }).click()
  return { page, base, panel, persona, actor, button, manage }
}

test('Tag filtering, copying, archiving and restoring a base card retain its identity and data', async (t) => {
  const { base, page, panel, button, actor, manage } = await setup(t)
  await button('按标签筛选').click()
  await panel.getByLabel('角色标签筛选').selectOption('Story')
  assert.equal(await button('编辑资料 · Reader').count(), 0)
  await manage()
  await button('复制角色卡').click()
  await button('编辑资料 · Writer · 副本').waitFor()
  await manage()
  await button('归档角色卡').click()
  await answer(page, '归档角色卡', '归档')
  await button('编辑资料 · Writer · 副本').waitFor()
  await button('编辑资料 · Writer').waitFor({ state: 'hidden' })
  await panel.getByText('已归档角色', { exact: true }).click()
  await button('恢复角色卡 · Writer').click()
  await button('编辑资料 · Writer').waitFor()
  const restored = await (await apiFetch(`${base}/api/characters/${actor.id}`)).json()
  assert.equal(restored.archivedAt, null)
  assert.deepEqual(restored.tags, ['Story'])
})

test('Permanent persona binding controls new direct-chat previews and can be removed', async (t) => {
  const { page, panel, button, persona, manage } = await setup(t)
  await manage()
  const binding = panel.getByRole('combobox', { name: /固定用户人设/ })
  await binding.selectOption(persona.id)
  await page.getByText('人设绑定已更新', { exact: true }).waitFor()
  await button('返回列表').click()
  await button('新对话 · Writer').click()
  const dialog = page.getByRole('dialog', { name: '选择新对话的开场白' })
  await dialog.getByText('Hi Reader', { exact: true }).waitFor()
  await dialog.getByRole('button', { name: '取消' }).click()
  await manage()
  assert.equal(await binding.inputValue(), persona.id)
  const saved = page.waitForResponse((r) => r.request().method() === 'PUT' && r.url().endsWith('/persona'))
  await binding.selectOption('')
  assert.equal((await saved).status(), 200)
  await button('返回列表').click()
  await button('新对话 · Writer').click()
  await dialog.getByText('Hi User', { exact: true }).waitFor()
})

test('Library import supports safe YAML, CHARX and BYAF archives', async (t) => {
  const { panel, button } = await setup(t)
  const input = panel.getByLabel('选择角色卡文件')
  const accept = await input.getAttribute('accept')
  for (const ext of ['.json', '.png', '.charx', '.yaml', '.yml', '.byaf']) assert(accept.split(',').includes(ext))
  const upload = async (ext, name, buffer) => {
    await input.setInputFiles({ name: name + ext, mimeType: 'application/octet-stream', buffer: Buffer.from(buffer) })
    await button(`编辑资料 · ${name}`).waitFor()
  }
  const json = (data) => strToU8(JSON.stringify(data))
  await upload('.yaml', 'North', 'name: North\ncontext: Cold')
  await upload(
    '.charx',
    'South',
    zipSync({ 'card.json': json({ spec: 'chara_card_v3', spec_version: '3.0', data: { name: 'South' } }) }),
  )
  await upload(
    '.byaf',
    'East',
    zipSync({ 'manifest.json': json({ characters: ['one.json'] }), 'one.json': json({ name: 'East' }) }),
  )
})
