import assert from 'node:assert/strict'
import { test } from 'node:test'
import { answer } from './confirmation.mjs'
import { apiFetch, fixture } from './fixture.mjs'

test('World info keeps drafts, limits speakers, and preserves advanced fields when toggling', async (t) => {
  const { page, base, post } = await fixture(t)
  await page.setViewportSize({ width: 760, height: 720 })
  const [one, two, player] = await Promise.all(['Alice', 'Bob', 'Player'].map((name) => post('/characters', { name })))
  const world = await post('/worlds', {
    name: 'World',
    description: '',
    worldTime: null,
    actors: [one.id, two.id, player.id],
  })
  const root = `/worlds/${world.id}`
  const chat = await post(`${root}/chats`, {
    roster: { actors: [one.id, two.id], player: player.id, muted: [] },
    options: {},
  })
  const path = `${root}/chats/${chat.id}`
  const get = async (path) => (await apiFetch(`${base}/api${path}`)).json()
  const entries = () => get(`${root}/lore?chat=${chat.id}`)
  const { members, cursor } = await get(path)
  const preview = async (id, text) =>
    JSON.stringify(
      (
        await post(`${path}/prompt-preview`, {
          revision: cursor.revision,
          operation: { type: 'ask', target: members.find((m) => m.characterId === id).id, text },
        })
      ).messages,
    )
  await page.goto(base)
  const open = () => page.locator('nav').getByRole('button', { name: '世界书' }).click()
  const panel = page.getByRole('complementary', { name: '世界书', exact: true })
  const click = (name) => panel.getByRole('button', { name, exact: true }).click()
  const field = (name) => panel.getByLabel(name, { exact: true })
  const pick = (name, value) => panel.getByRole('combobox', { name, exact: true }).selectOption(value)
  const section = (name) => panel.getByText(name, { exact: true }).click()
  await open()
  await click('新建条目')
  await field('标题').fill('Atlas')
  await field('条目内容').fill('Only the lighthouse keeper knows')
  await field('关键词，每行一个').fill('dock')
  await open()
  await open()
  assert.equal(await field('标题').inputValue(), 'Atlas')
  await field('共享到当前世界').check()
  await pick('插入位置', 'depth')
  await field('插入深度').fill('1')
  await pick('消息角色', 'user')
  await section('关键词匹配')
  await field('辅助关键词，每行一个').fill('bell\nmoon')
  await pick('辅助条件', 'all')
  await pick('区分大小写', 'false')
  await field('扫描深度').fill('8')
  await section('可见范围')
  await pick('玩家人设', player.id)
  await field('Alice').check()
  await section('触发场合')
  await field('正常发言与接话').check()
  await section('时效与递归')
  await field('持续').fill('4')
  await field('冷却').fill('3')
  assert.equal(await panel.evaluate((el) => el.scrollWidth > el.clientWidth), false)
  await click('保存')
  const enabled = field('启用 · Atlas')
  await enabled.waitFor()
  const [saved] = await entries()
  assert.equal(saved.chatId, null)
  assert.deepEqual(saved.triggers, ['normal'])
  assert.deepEqual(saved.characterIds, [one.id])
  assert.equal(saved.personaId, player.id)
  assert.equal(saved.depth, 1)
  assert.equal(saved.role, 'user')
  assert.equal(saved.sticky, 4)
  assert.equal(saved.cooldown, 3)
  assert.equal(saved.caseSensitive, false)
  assert.equal(saved.scanDepth, 8)
  assert.match(await preview(one.id, 'Dock moon bell'), /lighthouse keeper/)
  assert.doesNotMatch(await preview(one.id, 'Dock bell'), /lighthouse keeper/)
  assert.doesNotMatch(await preview(two.id, 'Dock moon bell'), /lighthouse keeper/)
  const reply = page.waitForResponse((r) => r.request().method() === 'PATCH' && r.url().endsWith(saved.id))
  await enabled.click()
  assert.equal((await reply).status(), 200)
  const [off] = await entries()
  assert.deepEqual(off, { ...saved, enabled: false, updatedAt: off.updatedAt })
  await panel.getByRole('button', { name: /Atlas/ }).first().click()
  await click('删除')
  await answer(page, '删除世界书条目 · Atlas', '永久删除')
  await page.getByText('条目已删除', { exact: true }).waitFor()
  assert.equal((await entries()).length, 0)
})

test('World book import reports skipped entries and keeps regex keys intact', async (t) => {
  const { page, base, post } = await fixture(t)
  const chat = await post('/worlds/1/chats', { roster: { actors: [], muted: [] }, options: {} })
  await page.goto(base)
  await page.locator('nav').getByRole('button', { name: '世界书' }).click()
  const panel = page.getByRole('complementary', { name: '世界书', exact: true })
  const valid = {
    comment: 'Far harbor',
    key: ['/a,b/i'],
    content: 'Moonlight',
    position: 7,
    outletName: 'weather',
    triggers: ['future-type'],
  }
  const entries = { 0: valid, 1: { ...valid, comment: 'Excluded', characterFilter: { names: ['Other'] } } }
  await panel.getByLabel('导入世界书').setInputFiles({
    name: 'book.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify({ entries })),
  })
  await page.getByText(/已导入条目 1 \/ 2/).waitFor()
  await panel.getByLabel('搜索世界书').fill('Moonlight')
  await panel.getByRole('button', { name: /Far harbor/ }).click()
  assert.equal(await panel.getByLabel('出口名称').inputValue(), 'weather')
  await panel.getByLabel('标题').fill('Edited')
  await panel.getByRole('button', { name: '保存', exact: true }).click()
  await panel.getByRole('button', { name: /Edited/ }).waitFor()
  const book = await (await apiFetch(`${base}/api/worlds/1/lore?chat=${chat.id}`)).json()
  assert.equal(book.length, 1)
  assert.deepEqual(book[0].keys, valid.key)
  assert.deepEqual(book[0].triggers, valid.triggers)
  assert.equal(book[0].chatId, chat.id)
})
