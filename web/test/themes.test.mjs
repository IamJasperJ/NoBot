import assert from 'node:assert/strict'
import { test } from 'node:test'
import { answer } from './confirmation.mjs'
import { apiFetch, fixture } from './fixture.mjs'

function controls(page) {
  return {
    open: () => page.locator('nav').getByRole('button', { name: '用户设置' }).click(),
    picker: page.getByRole('combobox', { name: '主题', exact: true }),
    button: (name) => page.getByRole('button', { name, exact: true }),
  }
}

function waitForColor(page, selector, color) {
  return page.waitForFunction(
    ([selector, color]) => {
      const node = document.querySelector(selector)
      return node && getComputedStyle(node).color === color
    },
    [selector, color],
  )
}

test('Previewing a theme changes assistant messages without saving, and cancellation restores the active theme', async (t) => {
  const { page, base, post } = await fixture(t)
  const actor = await post('/characters', { name: 'Reader', greeting: 'Hello' })
  await post('/worlds/1/chats', { roster: { actors: [actor.id], muted: [] }, options: {} })
  const { open, picker, button } = controls(page)
  const selector = '#chat article[data-author="assistant"] .prose'
  const color = 'rgb(30, 170, 120)'
  const css = page.getByRole('textbox', { name: '自定义 CSS', exact: true })
  const writes = []
  page.on('request', (request) => {
    if (request.url().startsWith(`${base}/api/themes`) && request.method() !== 'GET') writes.push(request.method())
  })
  await page.goto(base)
  await open()
  await picker.selectOption('light')
  const original = await page.locator(selector).evaluate((node) => getComputedStyle(node).color)
  await button('新建主题').click()
  await page.getByRole('textbox', { name: '主题名称', exact: true }).fill('青竹')
  await css.fill(`${selector} { color: ${color}; }`)
  await button('预览样式').click()
  await waitForColor(page, selector, color)
  await button('取消预览').click()
  await waitForColor(page, selector, original)
  await button('查看整页效果').click()
  await waitForColor(page, selector, color)
  assert.equal(await page.locator('#prefs').isVisible(), false)
  await button('返回主题编辑').click()
  await waitForColor(page, selector, original)
  assert.equal(await css.inputValue(), `${selector} { color: ${color}; }`)
  assert.deepEqual(writes, [])
  await button('保存并使用').click()
  await waitForColor(page, selector, color)
  await button('编辑主题').waitFor()
  const [saved] = await (await apiFetch(`${base}/api/themes`)).json()
  assert.equal(saved.name, '青竹')
  assert.equal(await picker.inputValue(), saved.id)
  await page.reload()
  await waitForColor(page, selector, color)
  await open()
  await button('编辑主题').click()
  await css.fill(`${selector} { color: red; }`)
  await button('预览样式').click()
  await waitForColor(page, selector, 'rgb(255, 0, 0)')
  await button('取消').click()
  await waitForColor(page, selector, color)
  assert.deepEqual(writes, ['POST'])
  await button('编辑主题').click()
  assert.equal(await css.inputValue(), `${selector} { color: ${color}; }`)
  await css.fill(`${selector} { color: blue; }`)
  await button('保存并使用').click()
  await waitForColor(page, selector, 'rgb(0, 0, 255)')
  assert.deepEqual(writes, ['POST', 'PUT'])
  assert.equal(await picker.inputValue(), saved.id)
})

test('Server themes are selected per device and safe mode can disable CSS without deleting the theme', async (t) => {
  const { page, base, post } = await fixture(t)
  await page.emulateMedia({ colorScheme: 'dark' })
  const color = 'rgb(80, 160, 240)'
  const theme = await post('/themes', { name: '海蓝', colorScheme: 'dark', css: `.workspace { color: ${color}; }` })
  const { open, picker, button } = controls(page)
  const option = picker.locator(`option[value="${theme.id}"]`)
  await page.goto(base)
  await open()
  const original = await page.locator('.workspace').evaluate((node) => getComputedStyle(node).color)
  await picker.selectOption(theme.id)
  await waitForColor(page, '.workspace', color)
  await page.evaluate(() =>
    localStorage.removeItem(Object.keys(localStorage).find((key) => key.startsWith('nobot.appearance.'))),
  )
  await page.reload()
  await open()
  await option.waitFor({ state: 'attached' })
  assert.equal(await picker.inputValue(), 'dark')
  await waitForColor(page, '.workspace', original)
  await picker.selectOption(theme.id)
  await waitForColor(page, '.workspace', color)
  await page.goto(`${base}/?safe=1`)
  const disable = button('停用此设备的主题')
  await disable.waitFor()
  // Wait for the selected theme to finish loading to avoid incorrectly assuming safe mode is active before the CSS is downloaded.
  await open()
  await button('编辑主题').waitFor()
  await waitForColor(page, '.workspace', original)
  await disable.click()
  await page.goto(base)
  await open()
  await option.waitFor({ state: 'attached' })
  assert.equal(await picker.inputValue(), 'dark')
  await waitForColor(page, '.workspace', original)
  await picker.selectOption(theme.id)
  await waitForColor(page, '.workspace', color)
  await button('删除主题').click()
  const dialog = page.getByRole('dialog', { name: '删除主题 · 海蓝' })
  await dialog.waitFor()
  await page.keyboard.press('Escape')
  await dialog.waitFor({ state: 'detached' })
  assert.equal(await picker.inputValue(), theme.id)
  await button('删除主题').click()
  assert.match(await answer(page, '删除主题 · 海蓝', '永久删除'), /所有设备/)
  await option.waitFor({ state: 'detached' })
  await waitForColor(page, '.workspace', original)
  assert.deepEqual(await (await apiFetch(`${base}/api/themes`)).json(), [])
})
test('Imported CSS stays in the editor until preview and closing the panel removes the preview', async (t) => {
  const { page, base } = await fixture(t)
  const { open, button } = controls(page)
  const foreign = []
  page.on('request', (req) => {
    if (new URL(req.url()).origin !== base) foreign.push(req.url())
  })
  await page.setViewportSize({ width: 375, height: 760 })
  await page.goto(base)
  await open()
  const source = page.getByLabel('选择主题文件')
  await source.setInputFiles({
    name: 'sample.css',
    mimeType: 'text/css',
    buffer: Buffer.from('.workspace { color: #6145ab }'),
  })
  const field = page.getByRole('textbox', { name: '自定义 CSS', exact: true })
  await field.waitFor()
  const original = await page.locator('.workspace').evaluate((el) => getComputedStyle(el).color)
  const color = 'rgb(97, 69, 171)'
  assert.notEqual(original, color)
  assert.equal(await page.getByRole('textbox', { name: '主题名称' }).inputValue(), 'sample')
  assert.ok(await page.locator('.theme-editor').evaluate((el) => el.scrollWidth <= el.clientWidth))
  await button('预览样式').click()
  await waitForColor(page, '.workspace', color)
  await button('关闭面板').click()
  await waitForColor(page, '.workspace', original)
  await open()
  await button('新建主题').click()
  await field.fill('@import "https://example.invalid/external.css";')
  await button('预览样式').click()
  await page.locator('.theme-editor + [role=alert]').waitFor()
  assert.deepEqual(foreign, [])
  assert.deepEqual(await (await apiFetch(`${base}/api/themes`)).json(), [])
})
