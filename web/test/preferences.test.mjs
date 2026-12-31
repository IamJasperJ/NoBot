import assert from 'node:assert/strict'
import { test } from 'node:test'
import { apiFetch, fixture } from './fixture.mjs'

test('A model that declares OpenRouter token budgets can switch between a cap and effort', async (t) => {
  const { page, base, modelURL, post } = await fixture(t)
  const endpoint = await post('/endpoints', { name: 'Budget', protocol: 'openrouter', auth: 'none', baseUrl: modelURL })
  await post(
    `/endpoints/${endpoint.id}/limits`,
    {
      model: 'demo',
      revision: endpoint.revision,
      limits: { reasoningBudget: true },
    },
    'PUT',
  )
  const preset = await post('/prompt-presets/import', {
    source: { name: 'Budget', main_prompt: 'Start', reasoning_effort: 'medium' },
  })
  await post('/app-settings', { model: `${endpoint.id}/demo` }, 'PATCH')
  await post('/worlds/1/chats', { options: { promptPreset: preset.id }, roster: { actors: [], muted: [] } })
  await page.goto(base)
  const open = () => page.locator('nav').getByRole('button', { name: '生成设置', exact: true }).click()
  const limit = page.getByRole('spinbutton', { name: '推理 Token 上限' })
  const effort = page.getByRole('combobox', { name: '推理强度' })
  await open()
  await limit.fill('1024')
  assert.equal(await effort.inputValue(), 'auto')
  await page.getByRole('button', { name: '更新当前预设', exact: true }).click()
  await page.getByText('预设已更新', { exact: true }).waitFor()
  await page.reload()
  await open()
  assert.equal(await limit.inputValue(), '1024')
  await effort.selectOption('low')
  assert.equal(await limit.inputValue(), '')
})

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
  assert.equal(await panel.getByLabel('思考强度').count(), 0)
  await panel.getByLabel('温度').fill('0')
  await panel.getByLabel('最大回复').fill('768')
  await choose('保存默认值')
  await page.getByText('默认值已保存').waitFor()
  const settings = await get('/app-settings')
  assert.equal(settings.historyLimit, 210)
  assert.ok(!('thinking' in settings))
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

test('Reasoning is edited directly in the selected preset and survives switching and reloading', async (t) => {
  const { page, base, post } = await fixture(t)
  const create = (name, effort) =>
    post('/prompt-presets/import', {
      source: { name, main_prompt: 'Start', reasoning_effort: effort, show_thoughts: true },
    })
  const a = await create('A', 'medium')
  const b = await create('B', 'low')
  await post('/app-settings', { model: 'compatible/demo' }, 'PATCH')
  await post('/worlds/1/chats', { options: { promptPreset: a.id }, roster: { actors: [], muted: [] } })
  await page.goto(base)
  const panel = page.locator('aside.panel.left')
  const open = () => page.locator('nav').getByRole('button', { name: '生成设置', exact: true }).click()
  const select = (name) => panel.getByRole('combobox', { name, exact: true })
  const effort = select('推理强度')
  const summary = select('请求推理摘要')
  await open()
  assert.equal(await effort.inputValue(), 'medium')
  await effort.selectOption('none')
  assert.equal(await summary.count(), 0)
  await panel.getByRole('button', { name: '更新当前预设', exact: true }).click()
  await page.getByText('预设已更新', { exact: true }).waitFor()
  await select('本会话预设').selectOption(b.id)
  await summary.waitFor()
  assert.equal(await effort.inputValue(), 'low')
  await select('本会话预设').selectOption(a.id)
  await summary.waitFor({ state: 'detached' })
  await page.reload()
  await open()
  assert.equal(await effort.inputValue(), 'none')
  await panel.getByText('补全请求', { exact: true }).click()
  assert.equal(await effort.count(), 1)
  const settings = await (await apiFetch(`${base}/api/app-settings`)).json()
  assert.ok(!('thinking' in settings))
})
