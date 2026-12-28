import assert from 'node:assert/strict'
import { test } from 'node:test'
import { apiFetch, fixture } from './fixture.mjs'

test('Generation defaults and author notes persist at their own scopes; local controls do not send on Enter', async (t) => {
  const { page, base, post } = await fixture(t)
  const get = async (path) => (await apiFetch(`${base}/api${path}`)).json()
  const card = await post('/characters', { name: 'A', greeting: 'hello' })
  const chat = await post('/worlds/1/chats', { options: {}, roster: { actors: [card.id], muted: [] } })
  const panel = page.locator('aside.panel')
  const nav = (label) => page.locator('nav').getByRole('button', { name: label, exact: true }).click()
  const choose = (label) => panel.getByText(label, { exact: true }).click()
  const posts = []
  page.on('request', (r) => {
    if (r.url().endsWith('/runs')) posts.push(r.url())
  })
  await page.goto(base)
  await nav('用户设置')
  await panel.getByRole('heading', { name: '生成默认值' }).waitFor()
  const cap = panel.getByLabel('历史消息上限')
  assert.equal(await cap.inputValue(), '')
  await cap.fill('210')
  await panel.getByLabel('思考强度').selectOption('high')
  await panel.getByLabel('温度').fill('0')
  await panel.getByLabel('最大回复').fill('768')
  await choose('保存默认值')
  await page.getByText('默认值已保存').waitFor()
  const settings = await get('/app-settings')
  assert.equal(settings.historyLimit, 210)
  assert.equal(settings.thinking, 'high')
  assert.equal(settings.temperature, 0)
  assert.equal(settings.maxTokens, 768)
  await cap.fill('')
  const saved = page.waitForResponse((r) => r.url().endsWith('/app-settings') && r.request().method() === 'PATCH')
  await choose('保存默认值')
  assert.equal((await (await saved).json()).historyLimit, null)
  await panel.getByLabel('发送快捷键').waitFor()
  await panel.getByLabel('发送快捷键').selectOption('modifier')
  await panel.getByLabel('逐段显示回复').uncheck()
  await panel.getByLabel('跟随最新回复').uncheck()
  await nav('用户设置')
  await page.getByRole('button', { name: '会话菜单' }).click()
  await page.getByRole('button', { name: '历史会话' }).click()
  await choose('会话设置')
  await panel.getByLabel('作者注', { exact: true }).fill('Story guidance')
  await choose('作者注设置')
  await panel.getByLabel('间隔轮数').fill('2')
  await panel.getByLabel('注入深度').fill('3')
  await panel.getByLabel('同层顺序').fill('10')
  await panel.getByLabel('注入身份').selectOption('user')
  await panel.getByLabel('参与世界书扫描').check()
  await choose('保存修改')
  await page.getByText('会话设置已保存').waitFor()
  const { options } = await get(`/worlds/1/chats/${chat.id}`)
  assert.deepEqual(options.authorNote, {
    text: 'Story guidance',
    scan: true,
    interval: 2,
    depth: 3,
    order: 10,
    role: 'user',
  })
  await page.reload()
  const draft = page.locator('.draft')
  await draft.fill('first')
  await draft.press('Enter')
  assert.equal(await draft.inputValue(), 'first\n')
  await nav('用户设置')
  await panel.getByLabel('发送快捷键').waitFor()
  assert.equal(await panel.getByLabel('逐段显示回复').isChecked(), false)
  assert.equal(await panel.getByLabel('跟随最新回复').isChecked(), false)
  assert.deepEqual(posts, [])
})
