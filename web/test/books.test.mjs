import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { answer } from './confirmation.mjs'
import { apiFetch, fixture } from './fixture.mjs'

async function library(t, customWorld = false, embedded = false) {
  const { page, base, post } = await fixture(t)
  const card = await post('/characters', {
    name: '阿月',
    characterBook: embedded
      ? {
          name: '卡内资料',
          token_budget: 500,
          entries: [{ name: '港口', keys: ['海'], constant: true, content: '<b>港口仅在夜间开放。</b>' }],
        }
      : null,
  })
  const peer = customWorld && (await post('/characters', { name: '阿星' }))
  const world = peer
    ? await post('/worlds', { name: '港湾', description: '', worldTime: null, actors: [card.id, peer.id] })
    : { id: 1 }
  const root = `/worlds/${world.id}`
  const start = (actor) => post(`${root}/chats`, { roster: { actors: [actor.id], muted: [] }, options: {} })
  const other = peer && (await start(peer))
  const chat = await start(card)
  const get = async (path) => (await apiFetch(`${base}/api${path}`)).json()
  const list = () => get(`${root}/books?chat=${chat.id}`)
  const preview = async (cursor = chat) =>
    JSON.stringify(
      (
        await post(`${root}/chats/${cursor.id}/prompt-preview`, {
          revision: cursor.revision,
          operation: { type: 'ask', text: 'hello' },
        })
      ).messages,
    )
  await page.setViewportSize({ width: 375, height: 740 })
  const pane = page.getByRole('complementary', { name: '世界书', exact: true })
  const click = (name) => pane.getByRole('button', { name, exact: true }).click()
  const field = (name) => pane.getByRole('textbox', { name, exact: true })
  const row = (name) => pane.locator('.setting-entries button').filter({ hasText: name })
  const link = pane.getByRole('checkbox', { name: '本会话启用' })
  const worldLink = pane.getByRole('checkbox', { name: '本世界启用' })
  async function open() {
    await page.goto(base)
    await page.getByRole('button', { name: '展开信息栏' }).click()
    await page.locator('nav').getByRole('button', { name: '世界书' }).click()
    await click('世界书库')
    await pane.getByRole('button', { name: '新建世界书' }).waitFor()
  }
  await open()
  return { page, pane, card, chat, get, post, list, preview, click, field, row, link, worldLink, other, open }
}

async function createBook({ click, field, pane, row, link }) {
  await click('新建世界书')
  await field('世界书名称').fill('航海手记')
  await field('说明').fill('沿岸见闻')
  await click('创建世界书')
  assert.equal(await link.isChecked(), false)
  await click('新建条目')
  await field('标题').fill('灯塔')
  await pane.getByLabel('常驻上下文', { exact: true }).check()
  await field('条目内容').fill('LIGHTHOUSE_NOTE')
  await click('保存')
  await row('LIGHTHOUSE_NOTE').waitFor()
}

test('Persona and library panels share a world-specific book without silently exposing a private card', async (t) => {
  const { page, base, post } = await fixture(t)
  const player = await post('/characters', {
    name: 'Lin',
    characterBook: { name: 'Private', entries: [{ constant: true, content: 'SECRET' }] },
  })
  const guide = await post('/characters', { name: 'Guide' })
  const journal = await post('/worlds/1/books', { name: 'Journal' })
  await post('/worlds/1/chats', { roster: { actors: [guide.id], player: player.id, muted: [] }, options: {} })
  const library = async () => (await apiFetch(`${base}/api/worlds/1/books`)).json()
  const card = (await library()).find((book) => book.cardId === player.id)
  await page.goto(base)
  const open = (name) => page.locator('nav').getByRole('button', { name, exact: true }).click()
  await open('我的人设')
  const selector = page.getByRole('combobox', { name: '人设世界书' })
  assert.equal(await selector.inputValue(), '')
  await selector.selectOption(card.id)
  await answer(page, '绑定人设世界书 · Private', '取消')
  assert.equal(await selector.inputValue(), '')
  assert.ok((await library()).every((book) => book.personas.length === 0))
  await selector.selectOption(journal.id)
  await page.getByText('人设世界书已更新').waitFor()
  assert.equal(await selector.inputValue(), journal.id)
  await open('世界书')
  const pane = page.getByRole('complementary', { name: '世界书', exact: true })
  await pane.getByRole('button', { name: /Journal.*关联人设/ }).click()
  await pane.locator('summary').filter({ hasText: '关联人设 · 1' }).click()
  const toggle = pane.getByRole('checkbox', { name: 'Lin', exact: true })
  assert.ok(await toggle.isChecked())
  const remove = pane.getByRole('button', { name: '删除世界书' })
  assert.ok(await remove.isDisabled())
  await toggle.click()
  await pane.locator('summary').filter({ hasText: '关联人设 · 0' }).waitFor()
  assert.ok(await remove.isEnabled())
  assert.equal(await selector.inputValue(), '')
  assert.deepEqual((await library()).find((b) => b.id === card.id).actors, [player.id])
})

test('A named worldbook is linked explicitly and a separately edited copy never alters its source', async (t) => {
  const ui = await library(t)
  const { page, pane, list, preview, click, field, row, link, worldLink } = ui
  await createBook(ui)
  assert.equal(await worldLink.count(), 0)
  assert.doesNotMatch(await preview(), /LIGHTHOUSE_NOTE/)
  await click('编辑书名和说明')
  assert.equal(await field('说明').inputValue(), '沿岸见闻')
  await field('世界书名称').fill('海图')
  await click('保存修改')
  await pane.getByText('海图', { exact: true }).waitFor()
  await link.click()
  await pane.getByText('会话级覆写', { exact: true }).waitFor()
  assert.match(await preview(), /LIGHTHOUSE_NOTE/)
  await click('复制世界书')
  await field('世界书名称').fill('副本')
  await click('创建副本')
  await pane.getByText('副本', { exact: true }).waitFor()
  assert.equal(await link.isChecked(), false)
  await row('灯塔').click()
  await field('条目内容').fill('COPY_ONLY')
  await click('保存')
  await row('COPY_ONLY').waitFor()
  assert.doesNotMatch(await preview(), /COPY_ONLY/)
  await row('灯塔').click()
  await click('删除')
  assert.match(await answer(page, '删除世界书条目 · 灯塔', '永久删除'), /副本 · 原书/)
  await pane.getByText('没有匹配的条目。').waitFor()
  await click('删除世界书')
  await answer(page, '删除世界书 · 副本', '永久删除')
  await row('海图').waitFor()
  assert.equal((await list()).length, 1)
  await row('海图').click()
  await row('LIGHTHOUSE_NOTE').waitFor()
  assert.equal(await link.isChecked(), true)
  await link.click()
  await pane.getByText('原书', { exact: true }).waitFor()
  assert.doesNotMatch(await preview(), /LIGHTHOUSE_NOTE/)
  assert.ok(await pane.evaluate((el) => el.scrollWidth <= el.clientWidth))
})

test('World and chat overrides preserve visibility, precedence and the original across unlink and reset', async (t) => {
  const ui = await library(t, true)
  const { page, pane, post, preview, click, field, row, link, worldLink, other, open } = ui
  const notes = async (chat) => (await preview(chat)).match(/\w+_NOTE/g) ?? []
  const selected = (name) => pane.getByRole('button', { name, pressed: true }).waitFor()
  async function edit(expected) {
    await row(expected).click()
    assert.equal(await field('条目内容').inputValue(), expected)
  }
  async function reset(expected) {
    await click('重置覆写')
    const message = await answer(page, '重置覆写 · 航海手记', '重置覆写')
    assert.match(message, expected === 'WORLD_NOTE' ? /会话级覆写/ : /世界级覆写/)
    await row(expected).waitFor()
  }
  await createBook(ui)
  assert.equal(await worldLink.isChecked(), false)
  await worldLink.click()
  await pane.getByText('世界级覆写', { exact: true }).waitFor()
  assert.deepEqual(await notes(other), ['LIGHTHOUSE_NOTE'])
  await edit('LIGHTHOUSE_NOTE')
  await field('条目内容').fill('WORLD_NOTE')
  await pane.getByText('可见范围', { exact: true }).click()
  await pane.getByLabel('阿月', { exact: true }).check()
  await click('保存')
  await row('WORLD_NOTE').waitFor()
  assert.deepEqual(await notes(), ['WORLD_NOTE'])
  assert.deepEqual(await notes(other), [])

  await link.click()
  await selected('会话级覆写')
  assert.ok(await pane.evaluate((el) => el.scrollWidth <= el.clientWidth))
  await edit('WORLD_NOTE')
  await field('条目内容').fill('CHAT_NOTE')
  await click('保存')
  await row('CHAT_NOTE').waitFor()
  assert.deepEqual(await notes(), ['CHAT_NOTE'])

  await click('世界级覆写')
  await selected('世界级覆写')
  await edit('WORLD_NOTE')
  await pane.getByText('可见范围', { exact: true }).click()
  await pane.getByLabel('阿月', { exact: true }).uncheck()
  await click('保存')
  await row('WORLD_NOTE').waitFor()
  assert.deepEqual(await notes(other), ['WORLD_NOTE'])
  assert.deepEqual(await notes(), ['CHAT_NOTE'])
  await click('会话级覆写')
  await row('CHAT_NOTE').waitFor()
  await link.click()
  await row('WORLD_NOTE').waitFor()
  assert.deepEqual(await notes(), ['WORLD_NOTE'])
  await link.click()
  await row('CHAT_NOTE').waitFor()
  assert.deepEqual(await notes(), ['CHAT_NOTE'])

  await reset('WORLD_NOTE')
  assert.deepEqual(await notes(), ['WORLD_NOTE'])
  await click('世界级覆写')
  await selected('世界级覆写')
  await reset('LIGHTHOUSE_NOTE')
  assert.deepEqual(await notes(), ['LIGHTHOUSE_NOTE'])
  assert.deepEqual(await notes(other), ['LIGHTHOUSE_NOTE'])

  // When only Ayue's chat has the book enabled, A-Xing's chat can view the original book but cannot edit it.
  await worldLink.click()
  await pane.getByRole('button', { name: '世界级覆写' }).waitFor({ state: 'detached' })
  await pane.getByText('会话级覆写', { exact: true }).waitFor()
  assert.deepEqual(await notes(other), [])
  await post(`/worlds/${other.worldId}/select`, { chat: other.id })
  await open()
  await row('航海手记').click()
  await row('LIGHTHOUSE_NOTE').waitFor()
  assert.ok(await pane.getByRole('button', { name: '新建条目' }).isDisabled())
  await row('LIGHTHOUSE_NOTE').click()
  assert.equal(await field('条目内容').isEditable(), false)
})

test('V3 import reports skipped entries, paginates and searches, and exports independent JSON', async (t) => {
  const { page, pane, click, field, row, link, list, post } = await library(t)
  const entries = Array.from({ length: 41 }, (_, i) => ({
    name: `Entry ${i}`,
    content: `Body-${i}`,
    keys: [`key-${i}`],
    ...(i === 0 && { use_regex: true, extensions: { display_index: 0, selectiveLogic: 0 } }),
  }))
  entries.push({ content: 'restricted', extensions: { characterFilter: { names: ['foreign'] } } })
  const book = { spec: 'lorebook_v3', data: { name: '手册', entries } }
  await pane
    .getByLabel('选择世界书文件')
    .setInputFiles({ name: 'source.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(book)) })
  assert.equal(await field('世界书名称').inputValue(), '手册')
  await click('导入到书库')
  await page.getByText(/已跳过条目 1/).waitFor()
  await row('Entry 0').waitFor()
  assert.equal(await link.isChecked(), false)
  assert.equal(await pane.locator('.setting-entries li').count(), 40)
  await click('下一页')
  await row('Entry 40').waitFor()
  const search = pane.getByRole('searchbox', { name: '搜索书内条目' })
  await search.fill('key-37')
  await search.press('Enter')
  await row('Entry 37').waitFor()
  assert.equal(await pane.locator('.setting-entries li').count(), 1)
  const download = page.waitForEvent('download')
  await click('导出世界书')
  const result = await download
  const exported = JSON.parse(await readFile(await result.path(), 'utf8'))
  assert.equal(exported.spec, 'lorebook_v3')
  assert.equal(exported.data.entries.length, 41)
  assert.equal(exported.data.entries[0].use_regex, true)
  assert.doesNotMatch(JSON.stringify(exported), /restricted/)
  await page.getByText(/已导出条目 41.*已跳过条目 0/).waitFor()
  // If another chat changes the book version during editing, do not submit the old draft against the new version.
  await row('Entry 37').click()
  await field('条目内容').fill('local edit')
  const [saved] = await list()
  await post(`/worlds/1/books/${saved.id}`, { revision: saved.revision, name: '新版手册', description: '' }, 'PATCH')
  await click('保存')
  await pane.getByText('世界书已更新，草稿已保留。').waitFor()
  assert.equal(await field('条目内容').inputValue(), 'local edit')
  await click('合并到草稿')
  assert.equal(await field('条目内容').inputValue(), 'local edit')
  await click('保存')
  await row('local edit').waitFor()
  assert.equal((await list())[0].name, '新版手册')
})

test('An embedded book opens directly, saves its token limit and edits the library without mutating the card', async (t) => {
  const { page, pane, card, get, list, click, field, row, preview } = await library(t, false, true)
  await click('返回条目列表')
  await row('卡内资料').waitFor()
  assert.match(await row('卡内资料').innerText(), /500 tokens/)
  await row('卡内资料').click()
  const budget = pane.getByRole('spinbutton', { name: /本书预算/ })
  await budget.waitFor()
  assert.equal(await budget.inputValue(), '500')
  assert.match(await preview(), /港口仅在夜间开放/)
  assert.equal((await list()).length, 1)
  assert.deepEqual((await list())[0].actors, [card.id])
  await row('港口').waitFor()
  assert.equal(await pane.locator('.setting-entries b').count(), 0)
  const change = async (value) => {
    await budget.fill(value)
    const saved = page.waitForResponse((r) => r.request().method() === 'PUT' && r.url().includes('/budget'))
    await click('保存预算')
    assert.ok((await saved).ok())
    await row('港口').waitFor()
  }
  await change('0')
  assert.doesNotMatch(await preview(), /港口仅在夜间开放/)
  await change('')
  assert.match(await preview(), /港口仅在夜间开放/)
  assert.equal((await list())[0].cardBudget, null)
  await row('港口').click()
  await field('条目内容').fill('NEW_TEXT')
  await click('保存')
  await row('NEW_TEXT').waitFor()
  assert.equal((await preview()).match(/NEW_TEXT/g)?.length, 1)
  assert.deepEqual((await get(`/characters/${card.id}`)).characterBook, card.characterBook)
  assert.ok(await pane.evaluate((el) => el.scrollWidth <= el.clientWidth))
  await click('返回条目列表')
  await row('卡内资料').waitFor()
  assert.match(await row('卡内资料').innerText(), /仅用总预算/)
})

test('Toggling a book entry updates the active prompt while keeping its text intact', async (t) => {
  const ui = await library(t)
  await createBook(ui)
  await ui.link.click()
  await ui.pane.getByText('会话级覆写', { exact: true }).waitFor()
  const enabled = ui.pane.getByRole('checkbox', { name: '启用此条目 · 灯塔' })
  await enabled.click()
  await ui.row('LIGHTHOUSE_NOTE').filter({ hasText: '已停用' }).waitFor()
  assert.doesNotMatch(await ui.preview(), /LIGHTHOUSE_NOTE/)
  await enabled.click()
  await ui.row('LIGHTHOUSE_NOTE').filter({ hasText: '已启用' }).waitFor()
  assert.match(await ui.preview(), /LIGHTHOUSE_NOTE/)
})

test('World Info downloads top-level entries only after reviewing losses and allows cancellation', async (t) => {
  const { page, pane, click, row, post, list } = await library(t)
  const book = {
    name: 'Format review',
    entries: [
      { name: 'Allowed', uid: 42, content: 'World info text', keys: ['sky'] },
      { name: 'Literal', uid: 43, content: 'Not a regular expression', keys: ['/rain/i'], use_regex: false },
    ],
  }
  await pane
    .getByLabel('选择世界书文件')
    .setInputFiles({ name: 'input.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(book)) })
  await click('导入到书库')
  await row('Allowed').waitFor()
  await pane.getByLabel('世界书导出格式').selectOption('world-info')
  const downloads = []
  page.on('download', (d) => downloads.push(d))
  await click('导出世界书')
  const message = await answer(page, /导出世界书/, '取消')
  assert.match(message, /Literal/)
  assert.match(message, /已跳过条目 1/)
  assert.equal(downloads.length, 0)
  await click('导出世界书')
  const download = page.waitForEvent('download')
  await answer(page, /导出世界书/, '确认下载')
  const file = await download
  const actual = JSON.parse(await readFile(await file.path(), 'utf8'))
  assert.deepEqual(Object.keys(actual.entries), ['42'])
  assert.deepEqual(actual.entries[42].key, ['sky'])
  assert.equal(actual.entries[42].content, 'World info text')
  assert.equal(downloads.length, 1)
  assert.ok(await pane.evaluate((el) => el.scrollWidth <= el.clientWidth))
  const [saved] = await list()
  const sent = []
  page.on('request', (r) => {
    if (r.url().includes('/export')) sent.push(new URL(r.url()).pathname)
  })
  await click('导出世界书')
  await page.getByRole('dialog', { name: /导出世界书/ }).waitFor()
  const path = `/worlds/1/books/${saved.id}`
  await post(path, { revision: saved.revision, name: 'Changed', description: '' }, 'PATCH')
  const checked = page.waitForResponse((r) => r.url().includes('/export/check'))
  await answer(page, /导出世界书/, '确认下载')
  assert.equal((await checked).status(), 409)
  await page.getByText('世界书已被修改，请刷新后重试。').waitFor()
  assert.equal(downloads.length, 1)
  assert.deepEqual(sent, [`/api${path}/export`, `/api${path}/export/check`])
})

test('Entry conflicts require an explicit field choice and another save against the latest revision', async (t) => {
  const ui = await library(t)
  const { pane, click, field, row, get, post, list, page } = ui
  await createBook(ui)
  const [book] = await list()
  const path = `/worlds/1/books/${book.id}/entries`
  const item = `${path}/${(await get(path)).entries[0].id}`
  async function concurrent(content, title) {
    const { entry, revision } = await get(item)
    await post(item, { revision, entry: { ...entry, content, title } }, 'PUT')
    await click('保存')
    await pane.getByText('世界书已更新，草稿已保留。').waitFor()
  }
  await row('灯塔').click()
  await field('条目内容').fill('Local note')
  await concurrent('Remote note', '灯塔 2')
  const merge = pane.getByRole('button', { name: '合并到草稿' })
  assert.ok(await merge.isDisabled())
  assert.ok(await pane.getByRole('button', { name: '保存', exact: true }).isDisabled())
  await pane.getByRole('radio', { name: /我的草稿/ }).check()
  await click('合并到草稿')
  assert.equal(await field('条目内容').inputValue(), 'Local note')
  assert.equal(await field('标题').inputValue(), '灯塔 2')
  assert.equal((await get(item)).entry.content, 'Remote note')
  await click('保存')
  await row('Local note').waitFor()
  await row('Local note').click()
  await field('条目内容').fill('Another local note')
  await concurrent('Remote again', '灯塔 3')
  await click('加载最新版本')
  await answer(page, '放弃当前草稿？', '取消')
  assert.equal(await field('条目内容').inputValue(), 'Another local note')
  await click('加载最新版本')
  await answer(page, '放弃当前草稿？', '加载最新版本')
  assert.equal(await field('条目内容').inputValue(), 'Remote again')
  assert.equal(await field('标题').inputValue(), '灯塔 3')
})
test('A book rename can merge with a description changed elsewhere without overwriting it', async (t) => {
  const ui = await library(t)
  const { click, field, list, post, pane } = ui
  await createBook(ui)
  await click('编辑书名和说明')
  await field('世界书名称').fill('新手记')
  const [book] = await list()
  await post(`/worlds/1/books/${book.id}`, { revision: book.revision, name: book.name, description: '新说明' }, 'PATCH')
  await click('保存修改')
  await click('合并到草稿')
  assert.equal(await field('说明').inputValue(), '新说明')
  assert.equal(await field('世界书名称').inputValue(), '新手记')
  await click('保存修改')
  await pane.getByText('新手记', { exact: true }).waitFor()
  assert.equal((await list())[0].description, '新说明')
})

test('A scope change preserves the local text but cannot merge it into another scope', async (t) => {
  const ui = await library(t)
  const { chat, pane, click, field, row, list, post } = ui
  await createBook(ui)
  await row('灯塔').click()
  await field('条目内容').fill('Local only')
  const [book] = await list()
  await post(`/worlds/1/books/${book.id}/link`, { revision: book.revision, chat: chat.id, enabled: true }, 'PUT')
  await click('保存')
  await pane.getByText('当前编辑范围已改变，无法合并。请复制需要保留的内容。').waitFor()
  assert.equal(await field('条目内容').inputValue(), 'Local only')
  assert.equal(await pane.getByRole('button', { name: '合并到草稿' }).count(), 0)
  assert.ok(await pane.getByRole('button', { name: '保存', exact: true }).isDisabled())
  await click('取消')
  await row('LIGHTHOUSE_NOTE').waitFor()
})
