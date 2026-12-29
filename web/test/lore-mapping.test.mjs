import assert from 'node:assert/strict'
import { test } from 'node:test'
import { crc32 } from 'node:zlib'
import { fixture } from './fixture.mjs'

async function setup(t) {
  const { page, post, base } = await fixture(t)
  const actor = await post('/characters', {
    name: 'Reader',
    tags: ['Island'],
    characterBook: { entries: [{ constant: true, content: 'EMBEDDED', characterFilter: { names: ['Visitor'] } }] },
  })
  const chat = await post('/worlds/1/chats', { roster: { actors: [actor.id], muted: [] }, options: {} })
  const preview = async () =>
    JSON.stringify(
      (
        await post(`/worlds/1/chats/${chat.id}/prompt-preview`, {
          revision: chat.revision,
          operation: { type: 'ask', text: 'go' },
        })
      ).messages,
    )
  await page.goto(base)
  await page.locator('nav').getByRole('button', { name: '世界书' }).click()
  const pane = page.getByRole('complementary', { name: '世界书', exact: true })
  const click = (name) => pane.getByRole('button', { name, exact: true }).click()
  await click('世界书库')
  return { page, base, pane, click, actor, preview }
}

test('Foreign names are not automatically bound, card mappings apply only after explicit confirmation', async (t) => {
  const { page, pane, click, actor, preview } = await setup(t)
  await click('查看角色世界书')
  await pane.getByLabel('选择角色卡').selectOption(actor.id)
  const picker = pane.getByRole('combobox', { name: '角色 · Visitor' })
  await picker.waitFor()
  assert.equal(await picker.inputValue(), '')
  assert.doesNotMatch(await preview(), /EMBEDDED/)
  await picker.selectOption(actor.id)
  await click('保存卡内映射')
  await page.getByText('卡内映射已更新', { exact: true }).waitFor()
  assert.match(await preview(), /EMBEDDED/)
})

test('A combined filter is manually mapped and invalid entries carry an individual reason', async (t) => {
  const { pane, click, actor, preview } = await setup(t)
  const book = {
    name: 'New atlas',
    entries: [
      {
        constant: true,
        content: 'IMPORTED',
        characterFilter: [
          { type: 'character', name: 'Owner', state: 'required' },
          { type: 'tag', name: 'T', state: 'oneOf' },
        ],
      },
      { comment: 'Empty row', content: '' },
    ],
  }
  await pane
    .getByLabel('选择世界书文件')
    .setInputFiles({ name: 'atlas.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(book)) })
  await pane.getByRole('combobox', { name: '角色 · Owner' }).selectOption(actor.id)
  await pane.getByRole('combobox', { name: '角色标签 · T' }).selectOption('Island')
  await click('导入到书库')
  await pane.getByText(/跳过详情/).click()
  await pane.getByText('#2 Empty row · 正文为空').waitFor()
  await pane.getByRole('checkbox', { name: '本会话启用' }).click()
  await pane.getByText('会话级覆写', { exact: true }).waitFor()
  assert.match(await preview(), /IMPORTED/)
  await pane.locator('.setting-entries button').filter({ hasText: 'IMPORTED' }).click()
  await pane.getByText('可见范围', { exact: true }).click()
  const role = pane.getByRole('combobox', { name: '角色 · Reader', exact: true })
  assert.equal(await role.inputValue(), 'required')
  await role.selectOption('excluded')
  await click('保存')
  await pane.locator('.setting-entries button').filter({ hasText: 'IMPORTED' }).waitFor()
  assert.doesNotMatch(await preview(), /IMPORTED/)
})

test('NovelAI PNG import previews literal text and uses the embedded book name', async (t) => {
  const { pane, click } = await setup(t)
  const data = {
    name: 'Weather',
    lorebookVersion: 2,
    entries: [{ displayName: 'Sea', keys: ['water'], text: 'High tide', enabled: true }],
  }
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64',
  )
  const chunk = Buffer.from(`tEXtnaidata\0${Buffer.from(JSON.stringify(data)).toString('base64')}`)
  const length = Buffer.alloc(4)
  length.writeUInt32BE(chunk.length - 4)
  const checksum = Buffer.alloc(4)
  checksum.writeUInt32BE(crc32(chunk))
  const buffer = Buffer.concat([png.subarray(0, -12), length, chunk, checksum, png.subarray(-12)])
  await pane.getByLabel('选择世界书文件').setInputFiles({ name: 'import.png', mimeType: 'image/png', buffer })
  assert.equal(await pane.getByLabel('世界书名称').inputValue(), 'Weather')
  await click('导入到书库')
  await pane.locator('.setting-entries button').filter({ hasText: 'High tide' }).waitFor()
})
