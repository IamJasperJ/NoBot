import assert from 'node:assert/strict'
import { test } from 'node:test'
import { apiFetch, fixture } from './fixture.mjs'

const display = {
  scriptName: '编号',
  findRegex: '/raw-(\\d+)/g',
  replaceString: '显示$1',
  placement: [2],
  markdownOnly: true,
  minDepth: 0,
  maxDepth: 4,
}

async function setup(t) {
  const { page, base, post } = await fixture(t)
  const button = (name, root = page) => root.getByRole('button', { name, exact: true })
  const line = (text) => page.locator('#chat .prose').getByText(text, { exact: true })
  const panel = page.locator('#regex')
  const rule = (name) => panel.getByRole('checkbox', { name: `启用规则 · ${name}`, exact: true })
  async function open() {
    await button('会话菜单').click()
    await button('正则规则').click()
    await panel.getByText('角色卡正则').waitFor()
  }
  async function upload(file) {
    await page.goto(base)
    if (page.viewportSize().width < 760) await button('展开导航栏').click()
    await page.locator('nav').getByRole('button', { name: '角色管理' }).click()
    const saved = page.waitForResponse('**/characters/import?summary=true')
    await page.getByLabel('选择角色卡文件').setInputFiles(file)
    await page.getByRole('status').filter({ hasText: '内置正则' }).waitFor()
    return (await saved).json()
  }
  return { page, base, post, button, line, panel, rule, open, upload }
}

test('V3 embedded rules require approval, apply per target and keep their source card and history unchanged', async (t) => {
  const { page, base, post, button, line, panel, rule, open, upload } = await setup(t)
  const scripts = [
    display,
    { ...display, scriptName: '提示词', replaceString: '模型$1', markdownOnly: false, promptOnly: true },
    { ...display, scriptName: '可选', findRegex: '/显示/g', replaceString: '手动', disabled: true },
    { ...display, scriptName: '命令', placement: [3] },
    { ...display, scriptName: '无效', findRegex: '/[/' },
  ]
  const card = {
    spec: 'chara_card_v3',
    spec_version: '3.0',
    data: { name: '阿月', first_mes: 'raw-42', group_only_greetings: [], extensions: { regex_scripts: scripts } },
  }
  await page.setViewportSize({ width: 360, height: 710 })
  const actor = await upload({
    name: 'moon.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(card)),
  })
  await button('新对话 · 阿月').click()
  await line('raw-42').waitFor()
  await open()
  const first = rule('阿月 · 编号')
  assert.equal(await first.isChecked(), false)
  assert.ok(await rule('阿月 · 命令').isEnabled())
  assert.ok(await rule('阿月 · 无效').isDisabled())
  const row = panel.locator('.regex-entry').filter({ hasText: '编号' })
  await row.getByRole('button').click()
  await row.getByText(display.findRegex, { exact: true }).waitFor()
  await row.getByText('显示$1', { exact: true }).waitFor()
  await row.getByText(/消息深度.*0.*4/).waitFor()
  assert.ok(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth))
  await button('按原卡启用').click()
  await line('显示42').waitFor({ state: 'attached' })
  assert.ok(await first.isChecked())
  assert.ok(await rule('阿月 · 提示词').isChecked())
  assert.ok(await rule('阿月 · 命令').isChecked())
  assert.equal(await rule('阿月 · 可选').isChecked(), false)
  const { chat } = await (await apiFetch(`${base}/api/resume`)).json()
  assert.equal(chat.messages[0].content, 'raw-42')
  const preview = await post(`/worlds/1/chats/${chat.cursor.id}/prompt-preview`, {
    revision: chat.cursor.revision,
    operation: { type: 'ask', text: '好' },
  })
  assert.match(JSON.stringify(preview.messages), /模型42/)
  await rule('阿月 · 可选').click()
  await button('关闭面板').click()
  await line('手动42').waitFor()
  await page.reload()
  await line('手动42').waitFor()
  await open()
  await button('全部停用').click()
  await button('关闭面板').click()
  await line('raw-42').waitFor()
  const exported = await (await apiFetch(`${base}/api/characters/${actor.id}/export`)).json()
  assert.deepEqual(exported.data.extensions.regex_scripts, scripts)
})

test('V2 PNG rules can be enabled independently for each character in a group', async (t) => {
  const { page, base, post, button, line, panel, rule, open, upload } = await setup(t)
  const source = await post('/characters', { name: '阿月', extensions: { regex_scripts: [display] } })
  const png = await apiFetch(`${base}/api/characters/${source.id}/export?format=png&version=2`)
  const first = await upload({ name: 'moon.png', mimeType: 'image/png', buffer: Buffer.from(await png.arrayBuffer()) })
  const other = await post('/characters', {
    name: '海星',
    extensions: { regex_scripts: [{ ...display, replaceString: '海星$1' }] },
  })
  await post('/worlds/1/chats', {
    roster: { actors: [first.id, other.id], muted: [] },
    options: {},
    history: [first, other].map((a, i) => JSON.stringify({ name: a.name, is_user: false, mes: `raw-${i}` })).join('\n'),
  })
  await page.reload()
  await line('raw-0').waitFor()
  await open()
  await panel.getByText('阿月', { exact: true }).click()
  await button('按原卡启用').click()
  await line('显示0').waitFor()
  await line('raw-1').waitFor()
  await panel.getByText('海星', { exact: true }).click()
  assert.equal(await rule('海星 · 编号').isChecked(), false)
  await rule('海星 · 编号').click()
  await line('海星1').waitFor()
  await line('显示0').waitFor()
})
