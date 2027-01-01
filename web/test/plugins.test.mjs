import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { apiFetch, fixture } from './fixture.mjs'

async function samplePlugin(root) {
  const dir = join(root, 'sample')
  const manifest = {
    id: 'sample',
    apiVersion: 1,
    version: '1.0',
    name: '测试助手',
    description: '读取当前会话与选中的消息',
    settings: [{ key: 'prefix', label: '前缀', type: 'text', default: '默认前缀' }],
    actions: [
      { id: 'echo', label: '读取消息', placement: 'message' },
      { id: 'name', label: '读取会话', placement: 'chat' },
    ],
  }
  await mkdir(dir)
  await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest))
  await writeFile(
    join(dir, 'index.mjs'),
    `export function activate({ config, action }) {
      action('echo', ({ message }) => config.prefix + message.content)
      action('name', ({ chatId }) => String(chatId))
    }`,
  )
}

test('A local plugin exposes text-only chat and message actions only while enabled', async (t) => {
  const { page, base, post } = await fixture(t, undefined, samplePlugin)
  const actor = await post('/characters', { name: '阿月' })
  const chat = await post('/worlds/1/chats', {
    roster: { actors: [actor.id], muted: [] },
    options: {},
    history: ['第一条', '第二条'].map((mes) => JSON.stringify({ name: actor.name, is_user: false, mes })).join('\n'),
  })
  await page.goto(base)
  const button = (name) => page.getByRole('button', { name, exact: true })
  const plugins = page.locator('nav').getByRole('button', { name: '插件', exact: true })
  const form = page.getByRole('form', { name: '测试助手' })
  const enabled = form.getByRole('checkbox', { name: '启用插件' })
  const field = form.getByRole('textbox', { name: '前缀' })
  const save = form.getByRole('button', { name: '保存修改' })
  const chatMenu = button('会话菜单')
  const messageMenu = page
    .locator('article[data-id]')
    .filter({ hasText: '第一条' })
    .getByRole('button', { name: '消息操作' })
  const chatAction = '读取会话 · 测试助手'
  const messageAction = '读取消息 · 测试助手'
  async function checkDisabled() {
    await form.getByText('已停用 · 未运行').waitFor()
    assert.equal(await enabled.isChecked(), false)
    await plugins.click()
    for (const menu of [chatMenu, messageMenu]) {
      await menu.click()
      assert.equal(await menu.getAttribute('aria-expanded'), 'true')
      assert.equal(await button(chatAction).count(), 0)
      assert.equal(await button(messageAction).count(), 0)
      await page.keyboard.press('Escape')
    }
  }
  await plugins.click()
  assert.equal(await field.inputValue(), '默认前缀')
  await checkDisabled()
  await plugins.click()
  const prefix = '<b>已读</b><script>window.pluginTextRan=true</script>'
  await field.fill(prefix)
  await enabled.check()
  await save.click()
  await form.getByText('已启用 · 运行中').waitFor()
  await plugins.click()
  async function invoke(menu, name, other, result) {
    await menu.click()
    await button(name).waitFor()
    assert.equal(await button(other).count(), 0)
    await button(name).click()
    const dialog = page.getByRole('dialog', { name, exact: true })
    await dialog.getByText(result, { exact: true }).waitFor()
    assert.equal(await dialog.locator('b, script').count(), 0)
    await dialog.getByRole('button', { name: '关闭', exact: true }).click()
  }
  await button('写作工具').click()
  await button('命令与快捷回复').click()
  await page.getByRole('searchbox', { name: '搜索命令、快捷回复和插件动作' }).fill('读取会话')
  await button(`插件动作 · ${chatAction}`).click()
  await page
    .getByRole('dialog', { name: chatAction, exact: true })
    .getByText(String(chat.id), { exact: true })
    .waitFor()
  await button('关闭').click()
  await invoke(chatMenu, chatAction, messageAction, String(chat.id))
  await invoke(messageMenu, messageAction, chatAction, `${prefix}第一条`)
  assert.equal(await page.evaluate(() => window.pluginTextRan), undefined)
  await plugins.click()
  assert.equal(await field.inputValue(), prefix)
  await enabled.uncheck()
  await save.click()
  await checkDisabled()
})

async function multiplePlugins(root) {
  await samplePlugin(root)
  for (const [id, name, count] of [
    ['voice', '语音朗读', 2],
    ['canvas', '插画工作流', 32],
  ]) {
    const dir = join(root, id)
    const settings = Array.from({ length: count }, (_, i) => ({
      key: `value${i}`,
      label: `参数 ${i + 1}`,
      type: 'number',
      default: i,
    }))
    const manifest = { id, apiVersion: 1, version: '1.0', name, settings }
    await mkdir(dir)
    await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest))
    await writeFile(join(dir, 'index.mjs'), 'export function activate() {}')
  }
}

async function openManager(t, width) {
  const { base, page } = await fixture(t, undefined, multiplePlugins)
  await page.setViewportSize({ width, height: 740 })
  await page.goto(base)
  if (width < 760) await page.getByRole('button', { name: '展开信息栏' }).click()
  await page.locator('nav').getByRole('button', { name: '插件', exact: true }).click()
  if (width >= 760) await page.getByRole('button', { name: '展开到工作区' }).click()
  const button = (name) => page.getByRole('button', { name, exact: true })
  const form = (name) => page.getByRole('form', { name, exact: true })
  const search = page.getByRole('searchbox', { name: '搜索插件' })
  await search.waitFor()
  return { base, page, button, form, search }
}

test('Searching and saving another plugin keep each draft and enabled state independent', async (t) => {
  const { base, page, button, form, search } = await openManager(t, 1600)
  await button('测试助手').click()
  const helper = form('测试助手')
  const prefix = helper.getByRole('textbox', { name: '前缀' })
  const enabled = helper.getByRole('checkbox', { name: '启用插件' })
  await prefix.fill('未保存的助手配置')
  await enabled.check()
  await search.fill('插画')
  await button('语音朗读').waitFor({ state: 'hidden' })
  await button('插画工作流').click()
  const canvas = form('插画工作流')
  await canvas.getByRole('spinbutton', { name: '参数 32', exact: true }).fill('92')
  assert.equal(await page.getByRole('form').count(), 1)
  await canvas.getByRole('button', { name: '保存修改' }).click()
  await page.getByText('插件设置已保存', { exact: true }).waitFor()
  const stored = await (await apiFetch(`${base}/api/plugins`)).json()
  assert.equal(stored.find((p) => p.id === 'canvas').values.value31, 92)
  assert.deepEqual(
    stored.filter((p) => p.revision > 0).map((p) => p.id),
    ['canvas'],
  )
  await search.clear()
  await button('测试助手').click()
  assert.equal(await prefix.inputValue(), '未保存的助手配置')
  assert.equal(await enabled.isChecked(), true)
  await helper.getByRole('button', { name: '取消', exact: true }).click()
  assert.equal(await prefix.inputValue(), '默认前缀')
  assert.equal(await enabled.isChecked(), false)
})

test('Narrow plugin navigation opens one editor at a time and retains drafts on return', async (t) => {
  const { page, button, form, search } = await openManager(t, 360)
  const fits = (element) => element.evaluate((el) => el.scrollWidth <= el.clientWidth)
  assert.equal(await page.getByRole('form').count(), 0)
  await button('插画工作流').click()
  const canvas = form('插画工作流')
  const last = canvas.getByRole('spinbutton', { name: '参数 32', exact: true })
  await last.fill('72')
  assert.ok(await fits(canvas))
  assert.ok(await fits(page.locator('html')))
  await button('返回插件列表').click()
  await search.waitFor()
  assert.equal(await page.getByRole('form').count(), 0)
  await button('语音朗读').click()
  await form('语音朗读').waitFor()
  await button('返回插件列表').click()
  await button('插画工作流').click()
  assert.equal(await last.inputValue(), '72')
})
test('Filtering fields never submits the form, and unsaved changes survive closing the drawer', async (t) => {
  const { page, base, button, form } = await openManager(t, 1600)
  const plugins = page.locator('nav').getByRole('button', { name: '插件', exact: true })
  const canvas = form('插画工作流')
  const field = (n) => canvas.getByRole('spinbutton', { name: `参数 ${n}`, exact: true })
  const search = canvas.getByRole('searchbox', { name: '搜索设置' })
  const saved = []
  page.on('request', (req) => {
    if (req.method() === 'PUT') saved.push(req.url())
  })
  await button('插画工作流').click()
  await field(1).fill('88')
  await search.fill('参数 32')
  await search.press('Enter')
  assert.equal(await canvas.getByRole('spinbutton').count(), 1)
  await field(32).fill('43')
  await plugins.click()
  await plugins.click()
  await button('展开到工作区').click()
  await page.getByLabel('筛选插件').selectOption('未保存')
  await button('语音朗读').waitFor({ state: 'hidden' })
  await button('插画工作流').click()
  assert.equal(await field(32).inputValue(), '43')
  assert.equal(await field(1).inputValue(), '88')
  assert.deepEqual(saved, [])
  await search.fill('参数 32')
  await canvas.getByRole('button', { name: '保存修改' }).click()
  await page.getByText('插件设置已保存', { exact: true }).waitFor()
  const data = await (await apiFetch(`${base}/api/plugins`)).json()
  const { values } = data.find((p) => p.id === 'canvas')
  assert.equal(values.value0, 88)
  assert.equal(values.value31, 43)
  assert.equal(saved.length, 1)
})
