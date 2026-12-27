import assert from 'node:assert/strict'
import { test } from 'node:test'
import { apiFetch, fixture } from './fixture.mjs'

test('Card editing keeps long greetings and author metadata intact when changing one alternative', async (t) => {
  const { page, base, post } = await fixture(t)
  const alternates = Array.from({ length: 47 }, (_, i) => `Scene ${i + 1}\r\n${'a'.repeat(1000)}`)
  const data = {
    name: 'Journal',
    creator: 'Author',
    creator_notes_multilingual: { en: 'Read the journal', zh: '阅读日记' },
    source: ['https://example.invalid/original'],
    creation_date: 120,
    modification_date: 188,
    assets: [{ name: 'Cover', type: 'icon', ext: 'png', uri: 'https://example.invalid/cover.png' }],
    character_version: '2.5',
    creator_notes: 'Notes\r\n'.repeat(2400),
    description: 'One\r\nTwo',
    first_mes: 'First\r\nSecond',
    alternate_greetings: alternates,
    group_only_greetings: ['Group\r\nOne', 'Group two'],
  }
  const { id } = await post('/characters/import', { spec: 'chara_card_v3', spec_version: '3.0', data })
  await page.goto(base)
  await page.locator('nav').getByRole('button', { name: '角色管理', exact: true }).click()
  const panel = page.locator('aside.panel')
  const click = (name) => panel.getByRole('button', { name, exact: true }).click()
  const external = []
  page.on('request', (req) => {
    if (new URL(req.url()).hostname === 'example.invalid') external.push(req.url())
  })
  await click('编辑资料 · Journal')
  await panel.getByText('导入信息（V3）', { exact: true }).click()
  for (const label of ['Read the journal', '阅读日记', data.source[0], 'Cover · icon · png']) {
    await panel.getByText(label, { exact: true }).waitFor()
  }
  assert.deepEqual(external, [])
  const select = panel.getByLabel('选择备选开场白', { exact: true })
  await select.selectOption('46')
  assert.equal(await panel.getByRole('textbox', { name: /^备选开场白 / }).count(), 1)
  const field = panel.getByLabel('备选开场白 47', { exact: true })
  assert.equal(await field.inputValue(), alternates[46].replace('\r\n', '\n'))
  await field.fill('Changed')
  await click('添加备选开场白')
  await panel.getByLabel('备选开场白 48', { exact: true }).fill('New')
  await select.selectOption('0')
  await click('删除备选开场白 1')
  await select.selectOption('45')
  assert.equal(await panel.getByLabel('备选开场白 46', { exact: true }).inputValue(), 'Changed')
  await panel.locator('summary').filter({ hasText: '作者信息' }).click()
  assert.equal(await panel.getByLabel('角色卡作者').inputValue(), data.creator)
  assert.equal(await panel.getByLabel('角色版本').inputValue(), data.character_version)
  assert.equal(await panel.getByLabel('作者备注').inputValue(), data.creator_notes.replaceAll('\r\n', '\n'))
  const saved = page.waitForRequest(
    (request) => request.method() === 'PATCH' && request.url().endsWith(`/characters/${id}`),
  )
  await click('保存修改')
  const expected = [...alternates.slice(1, -1), 'Changed', 'New']
  assert.deepEqual((await saved).postDataJSON().patch, { alternateGreetings: expected })
  await panel.getByRole('button', { name: '编辑资料 · Journal' }).waitFor()
  const result = await (await apiFetch(`${base}/api/characters/${id}/export`)).json()
  assert.deepEqual(result.data.alternate_greetings, expected)
  assert.deepEqual(result.data.group_only_greetings, data.group_only_greetings)
  assert.deepEqual(result.data.creator_notes_multilingual, data.creator_notes_multilingual)
  assert.deepEqual(result.data.assets, data.assets)
  assert.equal(result.data.creator_notes, data.creator_notes)
  assert.equal(result.data.first_mes, data.first_mes)
})
