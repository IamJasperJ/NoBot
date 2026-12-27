import assert from 'node:assert/strict'
import { test } from 'node:test'
import { apiFetch, fixture } from './fixture.mjs'

async function openWorkspace(t) {
  const { page, base, post } = await fixture(t)
  const actor = await post('/characters', { name: 'Reader' })
  const start = (world, title, history) =>
    post(`/worlds/${world}/chats`, {
      roster: { actors: [actor.id], muted: [] },
      options: { title },
      history: history.map((line) => JSON.stringify({ is_user: false, name: 'Reader', ...line })).join('\n'),
    })
  const original = await start(1, 'A short walk', [
    { mes: 'Under the trees', swipes: ['Under the trees', 'Over the hill'], swipe_id: 0 },
  ])
  async function set(cursor, name, value, characterId = null) {
    return post(
      `/worlds/${cursor.worldId}/chats/${cursor.id}/variables`,
      { revision: cursor.revision, change: { name, value, characterId } },
      'PUT',
    )
  }
  let current = await set(original, 'A', 'first')
  current = await set(current, 'Z', 'public-in-forest')
  await set(current, 'secret', 'private-in-forest', actor.id)
  const another = await post('/worlds', {
    name: 'Sea',
    description: 'A coast',
    worldTime: 'Year 8',
    actors: [actor.id],
  })
  const other = await start(another.id, 'Evening', [{ mes: 'Sea marker' }, { mes: 'The water is calm.' }])
  await set(other, 'Z', 'public-at-sea')
  await post('/worlds/1/select', { chat: original.id })
  const get = async (path) => (await apiFetch(`${base}/api${path}`)).json()
  const requests = []
  page.on('request', (r) => requests.push([r.method(), new URL(r.url()).pathname]))
  await page.setViewportSize({ width: 1440, height: 840 })
  await page.goto(base)
  const draft = page.locator('.draft')
  const track = page.locator('.tracker')
  const button = (name, root = page) => root.getByRole('button', { name, exact: true })
  const nav = (name) => button(name, page.locator('nav'))
  const sidebar = page.locator('.rail-left')
  await track.getByText('public-in-forest', { exact: true }).waitFor()
  await button('打开会话 · A short walk', sidebar).waitFor()
  return { page, base, post, get, actor, original, other, another, requests, draft, track, button, nav, sidebar }
}

test('Expanding another world is read-only. Selecting and searching stay scoped, preserving unsent drafts', async (t) => {
  const { page, get, other, another, original, requests, draft, button, sidebar, track, nav } = await openWorkspace(t)
  const target = `/api/worlds/${another.id}/chats`
  assert.equal(requests.filter(([, path]) => path === target).length, 0)
  await draft.fill('Waiting in the forest')
  await button('展开世界 · Sea').click()
  await button('打开会话 · Evening', sidebar).waitFor()
  assert.equal(requests.filter(([, path]) => path === target).length, 1)
  assert.equal(requests.filter(([method]) => method === 'POST').length, 0)
  assert.equal((await get('/resume')).chat.cursor.id, original.id)
  await nav('角色管理').click()
  await nav('世界列表').click()
  await button('打开会话 · Evening', sidebar).click()
  await track.getByText('public-at-sea', { exact: true }).waitFor()
  assert.doesNotMatch(await track.innerText(), /in-forest/)
  assert.match(await track.innerText(), /Year 8/)
  assert.equal(await draft.inputValue(), '')
  assert.equal((await get('/resume')).chat.cursor.id, other.id)
  await draft.fill('Tide')
  const search = page.getByRole('searchbox', { name: '在当前世界搜索' })
  await search.fill('Under the trees')
  assert.equal(requests.filter(([, p]) => p.endsWith('/search')).length, 0)
  await search.press('Enter')
  await sidebar.getByText('没有匹配的记录').waitFor()
  await search.fill('Sea marker')
  await search.press('Enter')
  await button('打开会话 · Evening', sidebar).click()
  await page.locator('#chat .prose').getByText('Sea marker').waitFor()
  await button('打开会话 · A short walk', sidebar).click()
  await track.getByText('public-in-forest', { exact: true }).waitFor()
  assert.equal(await draft.inputValue(), 'Waiting in the forest')
  assert.equal(requests.filter(([, p]) => p.endsWith('/runs')).length, 0)
})

test('The inspector follows branch variables, keeps only pinned keys and never displays private values', async (t) => {
  const { page, button, nav, track, draft } = await openWorkspace(t)
  assert.doesNotMatch(await track.innerText(), /private-in-forest|secret/)
  await button('置顶变量 · Z').click()
  assert.equal(await track.locator('dt span').first().textContent(), 'Z')
  await nav('变量').click()
  await page.getByLabel('变量范围', { exact: true }).waitFor()
  await nav('信息追踪').click()
  await button('取消置顶变量 · Z').waitFor()
  await page.reload()
  await button('取消置顶变量 · Z').waitFor()
  assert.doesNotMatch(await page.evaluate(() => JSON.stringify(localStorage)), /private-in-forest|public-in-forest/)
  await draft.fill('Keep the draft')
  await button('下一版').click()
  await page.locator('#chat .prose').getByText('Over the hill').waitFor()
  await track.getByText('public-in-forest').waitFor({ state: 'detached' })
  await button('上一版').click()
  await track.getByText('public-in-forest').waitFor()
  assert.equal(await draft.inputValue(), 'Keep the draft')
})

test('Desktop widths, expansion, collapse, focus and keyboard resizing retain a single mounted chat', async (t) => {
  const { page, nav, button, draft } = await openWorkspace(t)
  await draft.fill('Draft stays mounted')
  const el = await draft.elementHandle()
  const left = page.locator('.rail-left')
  const right = page.locator('.rail-right')
  const divider = page.getByRole('separator', { name: '导航栏宽度', exact: true })
  const old = await left.boundingBox()
  const handle = await divider.boundingBox()
  await page.mouse.move(handle.x + handle.width / 2, handle.y + 30)
  await page.mouse.down()
  await page.mouse.move(handle.x + handle.width / 2 + 55, handle.y + 30, { steps: 5 })
  await page.mouse.up()
  assert.equal((await left.boundingBox()).width, old.width + 55)
  await divider.press('ArrowLeft')
  assert.equal((await left.boundingBox()).width, old.width + 43)
  await nav('变量').click()
  await page.getByLabel('变量范围', { exact: true }).waitFor()
  const width = (await right.boundingBox()).width
  await nav('展开到工作区').click()
  assert.ok((await right.boundingBox()).width > width)
  await nav('还原侧栏').click()
  await nav('收起信息栏').click()
  await right.waitFor({ state: 'detached' })
  await button('沉浸阅读').click()
  await left.waitFor({ state: 'hidden' })
  await button('恢复工具栏').click()
  await left.waitFor()
  assert.ok(await el.evaluate((n) => n.isConnected))
  assert.equal(await draft.inputValue(), 'Draft stays mounted')
  await page.reload()
  await left.waitFor()
  assert.equal((await left.boundingBox()).width, old.width + 43)
  assert.equal(await right.count(), 0)
  await divider.dblclick()
  assert.equal((await left.boundingBox()).width, old.width)
  await nav('展开信息栏').click()
  await right.waitFor()
})

test('Mobile panels are mutually exclusive, and going back leaves reading position and input intact', async (t) => {
  const { page, draft, nav, button } = await openWorkspace(t)
  await page.setViewportSize({ width: 360, height: 700 })
  await nav('展开导航栏').waitFor()
  await draft.fill('Mobile draft')
  await nav('展开导航栏').click()
  await page.locator('.projects').waitFor()
  await nav('展开信息栏').click()
  assert.equal(await page.locator('.rail').count(), 1)
  await nav('变量').click()
  await page.getByLabel('变量范围', { exact: true }).waitFor()
  await button('关闭面板').click()
  await draft.waitFor()
  await nav('更多工具').click()
  await nav('回复格式').click()
  await page.locator('aside#format').waitFor()
  await page.keyboard.press('Escape')
  await draft.waitFor()
  assert.equal(await draft.inputValue(), 'Mobile draft')
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
})

test('Changing the reading width, inspector size or focus keeps the same long-form passage at the top', async (t) => {
  const { page, post, base } = await fixture(t)
  const actor = await post('/characters', { name: 'Reader' })
  const history = Array.from({ length: 105 }, (_, i) =>
    JSON.stringify({
      name: 'Reader',
      is_user: false,
      mes: `A long paragraph ${i} follows the river, over the old bridge and across the town. `.repeat((i % 9) + 3),
    }),
  ).join('\n')
  await post('/worlds/1/chats', { roster: { actors: [actor.id], muted: [] }, options: {}, history })
  const button = (name) => page.getByRole('button', { name, exact: true })
  await page.setViewportSize({ width: 1330, height: 800 })
  await page.goto(base)
  await button('加载更早的消息').click()
  await page.locator('#chat[data-loaded="105"]').waitFor()
  const row = page.locator('article[data-id="67"]')
  await row.evaluate((el) => el.scrollIntoView({ block: 'start' }))
  const check = async () => {
    const offset = await row.evaluate(async (el) => {
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      return el.getBoundingClientRect().top - el.closest('#chat').getBoundingClientRect().top
    })
    assert.ok(Math.abs(offset) < 2, `Paragraph drift: ${offset}px`)
  }
  await check()
  for (const action of [
    '收起导航栏',
    '展开导航栏',
    '变量',
    '展开到工作区',
    '还原侧栏',
    '信息追踪',
    '沉浸阅读',
    '恢复工具栏',
  ]) {
    await button(action).click()
    await check()
  }
  await page.setViewportSize({ width: 390, height: 790 })
  await button('展开信息栏').click()
  await button('收起信息栏').click()
  await check()
})

test('Creating and opening a world in the project tree retains role selection and pages older chats on demand', async (t) => {
  const { page, base, post, requests, sidebar, button, nav, actor, get } = await openWorkspace(t)
  await button('新建世界', sidebar).click()
  await sidebar.getByLabel('世界名称', { exact: true }).fill('Mountain')
  await button('创建世界', sidebar).click()
  await page.getByRole('heading', { name: 'Mountain', exact: true }).first().waitFor()
  await button('发起对话 · 默认世界').click()
  await page.locator('#cast').waitFor()
  assert.equal((await get('/resume')).worldId, 1)
  await nav('世界列表').click()
  await button('打开会话 · A short walk', sidebar).waitFor()
  for (let n = 0; n < 22; n++)
    await post('/worlds/1/chats', { roster: { actors: [actor.id], muted: [] }, options: { title: `Chapter ${n}` } })
  requests.length = 0
  await page.goto(base)
  await button('打开会话 · Chapter 21', sidebar).waitFor()
  assert.equal(await sidebar.locator('.project-chat').count(), 18)
  await button('加载更多', sidebar).click()
  await button('打开会话 · Chapter 0', sidebar).waitFor()
  assert.equal(await sidebar.locator('.project-chat').count(), 23)
  assert.equal(requests.filter(([, path]) => path === '/api/worlds/1/chats').length, 2)
  assert.equal(requests.filter(([, path]) => path.endsWith('/messages')).length, 0)
})
