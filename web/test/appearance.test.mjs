import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fixture } from './fixture.mjs'

const background = (page) => page.locator('.workspace').evaluate((node) => getComputedStyle(node).backgroundImage)

test('Workspace controls use local assets and apply appearance without changing the chat', async (t) => {
  const { page, base, post } = await fixture(t)
  const actor = await post('/characters', { name: 'Reader', greeting: 'Hello' })
  await post('/worlds/1/chats', { roster: { actors: [actor.id], muted: [] }, options: {} })
  const unexpected = []
  page.on('request', (r) => {
    if (new URL(r.url()).origin !== base || r.method() !== 'GET') unexpected.push(r.url())
  })
  const button = (name) => page.getByRole('button', { name, exact: true })
  const nav = (name) => page.locator('nav').getByRole('button', { name, exact: true }).click()
  await page.goto(base)
  await page.locator('.prose').waitFor()
  const icons = page.locator('nav button svg')
  assert.equal(await page.locator('nav .view-tab').count(), 8)
  assert.equal(await page.locator('nav .rail-trigger').count(), 2)
  assert.equal(await page.locator('nav .bar-tools button').count(), 4)
  assert.ok(
    await icons.evaluateAll((nodes) =>
      nodes.every((svg) => svg.getBoundingClientRect().width > 0 && svg.childElementCount > 0),
    ),
  )
  await nav('生成设置')
  await page.getByText('导入与导出', { exact: true }).click()
  await page.getByLabel('导入预设文件').waitFor({ state: 'visible' })
  await nav('聊天背景')
  await page.getByLabel('上传背景到资料库').waitFor()
  assert.equal(await page.locator('.backgrounds button').count(), 0)
  assert.equal(await background(page), 'none')
  await page.getByRole('slider', { name: '背景模糊' }).press('ArrowRight')
  await page.reload()
  await page.locator('.prose').waitFor()
  assert.equal(await background(page), 'none')
  assert.equal(await page.locator('#chat').evaluate((node) => getComputedStyle(node).backdropFilter), 'blur(11px)')
  await button('沉浸阅读').click()
  await page.locator('nav').waitFor({ state: 'hidden' })
  await button('恢复工具栏').click()
  await page.locator('nav').waitFor()
  assert.deepEqual(unexpected, [])
})

test('A custom background survives reload and can be disabled and selected again', async (t) => {
  const { page, base } = await fixture(t)
  const open = () => page.locator('nav').getByRole('button', { name: '聊天背景' }).click()
  const image = page.getByRole('button', { name: '我的图片' })
  await page.goto(base)
  await open()
  await page.getByLabel('上传背景到资料库').setInputFiles({
    name: 'background.png',
    mimeType: 'image/png',
    buffer: Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    ),
  })
  await image.waitFor()
  const uploaded = await background(page)
  assert.match(uploaded, /\/api\/images\/[a-f0-9]{64}/)
  await page.reload()
  await open()
  assert.equal(await background(page), uploaded)
  await page.getByRole('button', { name: '无背景' }).click()
  assert.equal(await background(page), 'none')
  await page.evaluate(() => {
    const key = Object.keys(localStorage).find((key) => key.startsWith('nobot.appearance.'))
    localStorage.setItem(
      key,
      JSON.stringify({ ...JSON.parse(localStorage.getItem(key)), wallpaper: 'retired', size: 21 }),
    )
  })
  await page.reload()
  await open()
  assert.equal(await background(page), 'none')
  assert.equal(
    await page.locator('.workspace').evaluate((node) => getComputedStyle(node).getPropertyValue('--reading-size')),
    '21px',
  )
  await image.click()
  assert.equal(await background(page), uploaded)
})
test('Dark and Light apply to text and native controls without resetting reading preferences', async (t) => {
  const { page, base, post } = await fixture(t)
  const actor = await post('/characters', { name: 'Reader', greeting: 'Hello' })
  await post('/worlds/1/chats', { roster: { actors: [actor.id], muted: [] }, options: {} })
  await page.emulateMedia({ colorScheme: 'dark' })
  await page.goto(base)
  await page.evaluate(async () => {
    const { session } = await (await fetch('/api/access')).json()
    localStorage.setItem(
      `nobot.appearance.${session.account.id}`,
      JSON.stringify({ theme: 'warm', serif: true, size: 19 }),
    )
  })
  await page.reload()
  const settings = page.locator('nav').getByRole('button', { name: '用户设置' })
  const scheme = page.locator('aside').getByRole('combobox', { name: '主题', exact: true })
  const line = page.locator('article .prose')
  await line.waitFor()
  const text = () => line.evaluate((node) => getComputedStyle(node).color)
  const initial = await text()
  assert.equal(await line.evaluate((node) => getComputedStyle(node).fontSize), '19px')
  assert.equal(
    await line.evaluate((node) => getComputedStyle(node).fontFamily === getComputedStyle(document.body).fontFamily),
    true,
  )
  await settings.click()
  await scheme.waitFor()
  assert.deepEqual(await scheme.locator('option').allTextContents(), ['Dark', 'Light'])
  assert.equal(await scheme.inputValue(), 'dark')
  assert.equal(await page.getByText('宋体正文', { exact: true }).count(), 0)
  await scheme.selectOption('light')
  assert.equal(await scheme.evaluate((node) => getComputedStyle(node).colorScheme), 'light')
  const light = await text()
  assert.notEqual(light, initial)
  await page.reload()
  await line.waitFor()
  assert.equal(await text(), light)
  await settings.click()
  await scheme.selectOption('dark')
  assert.equal(await text(), initial)
})
test('Appearance search, per-theme colors and message labels stay local', async (t) => {
  const { page, base, post } = await fixture(t)
  const actor = await post('/characters', { name: 'Reader', greeting: '“Hello”' })
  await post('/worlds/1/chats', { roster: { actors: [actor.id], muted: [] }, options: {} })
  await page.emulateMedia({ colorScheme: 'dark' })
  await page.goto(base)
  const settings = page.locator('nav').getByRole('button', { name: '用户设置' })
  const quote = page.locator('.timeline .spoken')
  const color = () => quote.evaluate((node) => getComputedStyle(node).color)
  await quote.waitFor()
  assert.equal(await color(), 'rgb(239, 177, 108)')
  await settings.click()
  const search = page.getByPlaceholder('搜索设置')
  await search.fill('序号')
  await page.getByLabel('显示消息序号').check()
  await page.locator('.message-id').waitFor()
  assert.equal(await page.getByText('主题颜色', { exact: true }).isVisible(), false)
  await search.fill('')
  await page.getByText('主题颜色', { exact: true }).click()
  const paint = page.getByLabel('对白颜色')
  assert.equal(await paint.inputValue(), '#efb16c')
  await paint.fill('#cda249')
  assert.equal(await color(), 'rgb(205, 162, 73)')
  await page.reload()
  await quote.waitFor()
  assert.equal(await color(), 'rgb(205, 162, 73)')
  await settings.click()
  await page.getByRole('combobox', { name: '主题', exact: true }).selectOption('light')
  assert.notEqual(await color(), 'rgb(205, 162, 73)')
})

test('Compact Markdown preserves hard breaks, nested blocks and device-specific spacing', async (t) => {
  const { page, base, post } = await fixture(t)
  const greeting = [
    '# Station',
    'First  \nSecond',
    'Third\nFourth',
    '> A question\n>\n> An answer',
    '- Item\n  - Nested',
    '```text\nkeep  spaces\n\n  and indentation\n```',
  ].join('\n\n')
  const actor = await post('/characters', { name: 'Reader', greeting })
  await post('/worlds/1/chats', { roster: { actors: [actor.id], muted: [] }, options: {} })
  await page.goto(base)
  const prose = page.locator('article .prose')
  await prose.locator('h1').waitFor()
  const measure = () =>
    prose.evaluate((root) => {
      const style = getComputedStyle(root)
      const [hard, soft] = root.querySelectorAll(':scope > p')
      const lines = (el) => Math.round(el.getBoundingClientRect().height / parseFloat(style.lineHeight))
      return {
        size: style.fontSize,
        line: style.lineHeight,
        gap: getComputedStyle(soft).marginTop,
        hard: lines(hard),
        soft: lines(soft),
        heading: getComputedStyle(root.querySelector('h1')).fontSize,
        nested: getComputedStyle(root.querySelector('li ul')).marginBottom,
        quoted: getComputedStyle(root.querySelector('blockquote p+p')).marginTop,
      }
    })
  const compact = await measure()
  assert.deepEqual(compact, {
    size: '16px',
    line: '24.8px',
    gap: '4px',
    hard: 2,
    soft: 2,
    heading: '20px',
    nested: '0px',
    quoted: '4px',
  })
  assert.equal(await prose.locator('pre code').textContent(), 'keep  spaces\n\n  and indentation\n')
  const settings = page.locator('nav').getByRole('button', { name: '用户设置' })
  const spacing = (name) => page.getByRole('button', { name, exact: true }).click()
  await settings.click()
  await spacing('舒展排版')
  assert.deepEqual(await measure(), { ...compact, line: '27.52px', gap: '10px', quoted: '10px' })
  await page.reload()
  await prose.locator('h1').waitFor()
  assert.equal((await measure()).gap, '10px')
  await settings.click()
  await spacing('紧凑排版')
  assert.deepEqual(await measure(), compact)
})
