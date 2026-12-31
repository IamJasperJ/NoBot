import assert from 'node:assert/strict'
import { test } from 'node:test'
import { apiFetch, fixture } from './fixture.mjs'

const geometry = (page) =>
  page.evaluate(() => {
    function rect(selector) {
      const { x, y, width, height } = document.querySelector(selector).getBoundingClientRect()
      return { x, y, width, height }
    }
    return { bar: rect('.work-bar'), middle: rect('.reading'), text: rect('.prose'), input: rect('.composer') }
  })

test('A new character can start a chat and docked tools never change its line breaks', async (t) => {
  const { page, base } = await fixture(t)
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  page.on('console', (e) => {
    if (e.type() === 'error') errors.push(e.text())
  })
  await page.setViewportSize({ width: 1280, height: 820 })
  await page.goto(base)
  const click = (name) => page.getByRole('button', { name, exact: true }).click()
  const nav = (name) => page.locator('nav').getByRole('button', { name, exact: true }).click()
  await nav('角色管理')
  await click('新建角色')
  await page.getByLabel('姓名').fill('图书管理员')
  await page
    .getByRole('textbox', { name: '开场白', exact: true })
    .fill('*雨滴落在玻璃上，满是灰尘的书架后传来一阵很轻的脚步声。*\n\n「你的书已经到了。」')
  await click('创建角色')
  await click('新对话 · 图书管理员')
  await page.locator('.spoken').waitFor()
  await page.locator('.draft').fill('保留这份草稿')
  for (const width of [1440, 1280, 1024, 760]) {
    await page.setViewportSize({ width, height: 810 })
    await page.locator(`.workspace[data-mode="${width >= 1040 ? 'wide' : 'split'}"]`).waitFor()
    const before = await geometry(page)
    assert.equal(before.bar.height, 46)
    assert.ok(before.middle.width >= 408)
    assert.ok(before.middle.x > 0)
    await nav('生成设置')
    await page.getByRole('spinbutton', { name: '最大回复' }).waitFor()
    assert.deepEqual(await geometry(page), before)
    await nav('角色管理')
    await page.getByRole('button', { name: '角色列表' }).waitFor()
    assert.deepEqual(await geometry(page), before)
    const left = await page.locator('.rail-left').boundingBox()
    assert.ok(left.x + left.width <= before.middle.x)
    if (width >= 1040) {
      await nav('变量')
      const right = await page.locator('.rail-right').boundingBox()
      assert.ok(right.x >= before.middle.x + before.middle.width)
      assert.deepEqual(await geometry(page), before)
      await nav('信息追踪')
    }
    await nav('世界列表')
    assert.equal(await page.locator('.draft').inputValue(), '保留这份草稿')
  }
  await nav('用户设置')
  for (const [name, key] of [
    ['正文字号', 'ArrowRight'],
    ['行距', 'ArrowRight'],
  ])
    await page.getByRole('slider', { name }).press(key)
  const type = () =>
    page.locator('article .prose').evaluate((el) => [getComputedStyle(el).fontSize, getComputedStyle(el).lineHeight])
  assert.deepEqual(await type(), ['17px', '26.52px'])
  await page.reload()
  await page.locator('.spoken').waitFor()
  assert.deepEqual(await type(), ['17px', '26.52px'])
  await page.setViewportSize({ width: 360, height: 780 })
  await page.locator('.draft').fill('手机草稿')
  await nav('用户设置')
  await page.locator('.reading').waitFor({ state: 'hidden' })
  assert.equal(await page.locator('aside').count(), 1)
  await click('关闭面板')
  assert.equal(await page.locator('.draft').inputValue(), '手机草稿')
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 360)
  assert.deepEqual(errors, [])
})

test('Mobile toolbar toggles plugins and leaving a chat keeps its draft available from welcome history', async (t) => {
  const { page, base, post } = await fixture(t)
  const actor = await post('/characters', { name: 'Reader', greeting: 'Welcome back' })
  await post('/worlds/1/chats', { roster: { actors: [actor.id], muted: [] }, options: {} })
  await page.setViewportSize({ width: 360, height: 720 })
  await page.goto(base)
  const nav = page.getByRole('navigation')
  const plugins = nav.getByRole('button', { name: '插件', exact: true })
  const draft = page.locator('.draft')
  await draft.fill('Unsent')
  assert.equal(await nav.getByRole('button', { name: '历史会话' }).count(), 0)
  await nav.getByRole('button', { name: '展开信息栏' }).click()
  await plugins.click()
  await page.getByText('暂无可用插件', { exact: true }).waitFor()
  assert.equal(await plugins.getAttribute('aria-expanded'), 'true')
  await plugins.click()
  await nav.getByRole('button', { name: '展开信息栏' }).waitFor()
  await page.getByRole('button', { name: '会话菜单' }).click()
  await page.getByRole('button', { name: '退出对话' }).click()
  await page.getByRole('button', { name: '选择或创建角色' }).waitFor()
  await page.getByRole('main').getByRole('button', { name: '历史会话' }).click()
  await page.locator('.panel .list-item').filter({ hasText: 'Welcome back' }).click()
  await page.locator('.prose').getByText('Welcome back').waitFor()
  assert.equal(await draft.inputValue(), 'Unsent')
})

test('A swipe selects an existing reply and switching chats keeps drafts separate', async (t) => {
  const { page, base, post } = await fixture(t)
  const card = await post('/characters', { name: 'Reader' })
  const create = (history) =>
    post('/worlds/1/chats', { roster: { actors: [card.id], muted: [] }, options: {}, history })
  const first = await create(JSON.stringify({ is_user: false, name: 'Reader', mes: 'Earlier' }))
  const second = await create(
    JSON.stringify({
      is_user: false,
      name: 'Reader',
      mes: 'Version A',
      swipes: ['Version A', 'Version B'],
      swipe_id: 0,
    }),
  )
  const writes = []
  page.on('request', (r) => {
    if (r.method() === 'POST') writes.push(r.url())
  })
  await page.goto(base)
  await page.locator('.draft').fill('Unsent')
  await page.getByRole('button', { name: '下一版' }).click()
  await page.locator('article .prose').filter({ hasText: 'Version B' }).waitFor()
  assert.ok(writes.some((url) => url.endsWith('/branches')))
  assert.ok(!writes.some((url) => url.endsWith('/runs')))
  assert.equal(await page.locator('.draft').inputValue(), 'Unsent')
  assert.notEqual(first.id, second.id)
  const openChat = async (preview) => {
    await page.getByRole('button', { name: '会话菜单' }).click()
    await page.getByRole('button', { name: '历史会话' }).click()
    await page.locator('.panel .list-item').filter({ hasText: preview }).click()
    await page.locator('.prose').filter({ hasText: preview }).waitFor()
  }
  await openChat('Earlier')
  assert.equal(await page.locator('.draft').inputValue(), '')
  await page.locator('.draft').fill('Another')
  await openChat('Version B')
  assert.equal(await page.locator('.draft').inputValue(), 'Unsent')
})

test('Paging and adding narration preserve the current passage without probing every message', async (t) => {
  const { page, base, post } = await fixture(t)
  const actor = await post('/characters', { name: 'A' })
  const history = Array.from({ length: 103 }, (_, index) =>
    JSON.stringify({ name: index % 2 ? 'A' : 'User', is_user: index % 2 === 0, mes: `Line ${index + 1}` }),
  ).join('\n')
  const chat = await post('/worlds/1/chats', { roster: { actors: [actor.id], muted: [] }, options: {}, history })
  let queries = 0
  page.on('request', (r) => {
    if (r.url().endsWith('/alternatives')) queries++
  })
  await page.goto(base)
  const original = page.getByText('Line 44', { exact: true })
  await original.waitFor()
  const older = page.getByRole('button', { name: '加载更早的消息' })
  await older.scrollIntoViewIfNeeded()
  const position = async () => Math.round((await original.boundingBox()).y)
  const y = await position()
  await older.click()
  await page.getByText('Line 1', { exact: true }).waitFor()
  assert.ok(Math.abs(y - (await position())) < 2)
  await page.getByRole('button', { name: '写作工具' }).click()
  await page.getByRole('button', { name: '旁白' }).click()
  await page.locator('.draft').fill('An added line')
  await page.getByRole('button', { name: '旁白', exact: true }).click()
  await page.locator('article[data-id] .prose').getByText('An added line', { exact: true }).waitFor()
  assert.ok(Math.abs(y - (await position())) < 2)
  assert.equal(await page.locator('article[data-id]').count(), 104)
  assert.equal(queries, 0)
  assert.equal(
    (await (await apiFetch(`${base}/api/worlds/1/chats/${chat.id}`)).json()).messages.at(-1).kind,
    'narrator',
  )
})
test('Mobile reading stays at the last line when reply controls and a taller draft appear', async (t) => {
  const { page, base, post } = await fixture(t)
  const actor = await post('/characters', { name: 'Reader' })
  const mes = 'A long passage.\n\n'.repeat(36)
  await post('/worlds/1/chats', {
    roster: { actors: [actor.id], muted: [] },
    options: {},
    history: JSON.stringify({ name: 'Reader', is_user: false, mes, swipes: [mes, 'Another'], swipe_id: 0 }),
  })
  await page.setViewportSize({ width: 375, height: 740 })
  await page.goto(base)
  await page.getByRole('button', { name: '下一版' }).waitFor()
  const atEnd = () =>
    page.locator('.timeline').evaluate(async (node) => {
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      return node.scrollTop > 0 && node.scrollHeight - node.clientHeight - node.scrollTop < 2
    })
  assert.ok(await atEnd())
  await page.locator('.draft').fill('First line\nSecond line\nThird line')
  assert.ok(await atEnd())
})

test('Scrolling history keeps the transparent composer in place and a larger draft clears the last message', async (t) => {
  const { page, base, post } = await fixture(t)
  const actor = await post('/characters', { name: 'Guide' })
  const history = Array.from({ length: 24 }, (_, i) =>
    JSON.stringify({ name: 'Guide', is_user: false, mes: `Line ${i + 1}\n\nAnother paragraph` }),
  ).join('\n')
  await post('/worlds/1/chats', { roster: { actors: [actor.id], muted: [] }, options: {}, history })
  await page.goto(base)
  const chat = page.locator('#chat')
  const draft = page.locator('.draft')
  const latest = page.getByRole('button', { name: '回到最新', exact: true })
  const area = page.locator('.composer-area')
  const input = page.locator('.composer')
  await chat.locator('article').last().waitFor()
  const clear = () =>
    page.waitForFunction(() => {
      const chat = document.querySelector('#chat')
      const rows = chat.querySelectorAll('article')
      const input = document.querySelector('.composer').getBoundingClientRect()
      return (
        chat.scrollHeight - chat.clientHeight - chat.scrollTop < 2 &&
        rows[rows.length - 1].getBoundingClientRect().bottom <= input.top &&
        chat.getBoundingClientRect().bottom >= input.bottom
      )
    })
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 720 })
    await draft.fill('Some text\n'.repeat(4))
    await clear()
    assert.equal(await area.evaluate((n) => getComputedStyle(n).backgroundColor), 'rgba(0, 0, 0, 0)')
    assert.equal(await input.evaluate((n) => getComputedStyle(n).boxShadow), 'none')
    const before = await input.boundingBox()
    await chat.evaluate((n) => {
      n.scrollTop -= 420
    })
    await latest.waitFor()
    const position = await latest.boundingBox()
    assert.ok(position.width <= 44 && position.y + position.height <= before.y)
    assert.deepEqual(await input.boundingBox(), before)
    if (width === 1280) {
      await latest.waitFor({ state: 'detached', timeout: 5000 })
      assert.deepEqual(await input.boundingBox(), before)
      await chat.evaluate((n) => {
        n.scrollTop += 100
      })
    }
    await latest.click()
    await latest.waitFor({ state: 'detached' })
    await clear()
    await draft.fill('')
    await clear()
  }
})
