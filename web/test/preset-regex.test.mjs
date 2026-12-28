import assert from 'node:assert/strict'
import { test } from 'node:test'
import { apiFetch, fixture } from './fixture.mjs'

const display = {
  id: 'visible',
  scriptName: '屏幕颜色',
  findRegex: '/raw-(\\d+)/g',
  replaceString: 'shown-$1',
  placement: [2],
  markdownOnly: true,
  disabled: false,
}

async function setup(t, extensions) {
  const { page, base, post } = await fixture(t)
  await post('/app-settings', { model: 'compatible/test' }, 'PATCH')
  const preset = await post('/prompt-presets/import', { source: { name: 'Waves', main_prompt: 'Test', extensions } })
  const actor = await post('/characters', {
    name: 'Guide',
    greeting: 'raw-21',
    extensions: { regex_scripts: [{ ...display, scriptName: '卡内示例', findRegex: '/not-here/g' }] },
  })
  const chat = await post('/worlds/1/chats', {
    roster: { actors: [actor.id], muted: [] },
    options: { promptPreset: preset.id },
  })
  const path = `/worlds/1/chats/${chat.id}`
  const get = async (suffix = '') => (await apiFetch(`${base}/api${path}${suffix}`)).json()
  const preview = async () =>
    post(`${path}/prompt-preview`, {
      revision: (await get()).cursor.revision,
      operation: { type: 'ask', text: 'raw-13' },
    })
  const panel = page.locator('#regex')
  const button = (name, scope = page) => scope.getByRole('button', { name, exact: true })
  const rule = (name) => panel.getByRole('checkbox', { name: `启用规则 · Waves · ${name}`, exact: true })
  const toggle = panel.getByRole('checkbox', { name: '启用本会话正则', exact: true })
  const line = (value) => page.locator('#chat .prose').getByText(value, { exact: true })
  async function open() {
    await button('会话菜单').click()
    await button('正则规则').click()
    await panel.getByText('预设正则', { exact: true }).waitFor()
  }
  await page.setViewportSize({ width: 360, height: 740 })
  await page.goto(base)
  await open()
  return { page, panel, button, rule, open, toggle, get, line, preview }
}

test('Preset defaults require explicit approval and a chat pause preserves selected rules', async (t) => {
  const scripts = [
    { ...display, trimStrings: ['remove-only-this'], runOnEdit: true },
    {
      ...display,
      id: 'context',
      scriptName: '模型颜色',
      replaceString: 'model-$1',
      placement: [1, 2],
      markdownOnly: false,
      promptOnly: true,
    },
    { ...display, id: 'manual', scriptName: '可选规则', disabled: true },
    { ...display, id: 'script', scriptName: '互动界面', replaceString: '<script>window.mustNotRun = true</script>' },
    {
      ...display,
      id: 'plain',
      scriptName: '纯文本样式',
      findRegex: '/no-match/g',
      replaceString: '<style>.x {color:red}</style><div>Title</div>',
    },
    ...Array.from({ length: 5 }, (_, i) => ({
      ...display,
      id: `rule-${i}`,
      scriptName: `其他规则${i}`,
      disabled: true,
    })),
  ]
  const mirror = scripts.map((s, index) => (index ? s : { ...s, disabled: true }))
  const { page, panel, button, rule, open, toggle, get, line, preview } = await setup(t, {
    regex_scripts: scripts,
    SPreset: { RegexBinding: { regexes: mirror } },
  })
  await panel.getByText('角色卡正则', { exact: true }).waitFor()
  await panel.getByText('会话规则', { exact: true }).waitFor()
  await panel.getByText(/采用标准预设的开关/).waitFor()
  await panel.getByText(/HTML 仅显示文本/).waitFor()
  assert.equal(await rule('屏幕颜色').count(), 1)
  assert.equal(await rule('屏幕颜色').isChecked(), false)
  await panel.getByRole('button', { name: /屏幕颜色/ }).click()
  await panel.getByText('["remove-only-this"]', { exact: true }).waitFor()
  await panel.getByText(/原预设的编辑触发标记 · true/).waitFor()
  assert.ok(await rule('互动界面').isDisabled())
  assert.ok(await toggle.isChecked())
  await line('raw-21').waitFor({ state: 'attached' })
  const search = panel.getByRole('searchbox', { name: '搜索规则 · Waves' })
  await search.fill('模型')
  assert.equal(await rule('屏幕颜色').count(), 0)
  await rule('模型颜色').waitFor()
  await search.clear()
  assert.ok(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth))
  await button('按预设启用').click()
  await line('shown-21').waitFor({ state: 'attached' })
  assert.ok(await rule('屏幕颜色').isChecked())
  assert.ok(await rule('模型颜色').isChecked())
  assert.equal(await rule('可选规则').isChecked(), false)
  assert.equal(await rule('互动界面').isChecked(), false)
  assert.equal(await panel.getByLabel('启用规则 · Guide · 卡内示例').isChecked(), false)
  assert.equal((await get()).messages[0].content, 'raw-21')
  const active = JSON.stringify((await preview()).messages)
  assert.match(active, /model-21/)
  assert.match(active, /model-13/)
  await toggle.click()
  await line('raw-21').waitFor({ state: 'attached' })
  await panel.getByText(/正则已暂停/).waitFor()
  await page.reload()
  await open()
  assert.equal(await toggle.isChecked(), false)
  assert.ok(await rule('模型颜色').isChecked())
  const paused = JSON.stringify((await preview()).messages)
  assert.match(paused, /raw-21/)
  assert.match(paused, /raw-13/)
  await toggle.click()
  await line('shown-21').waitFor({ state: 'attached' })
  await rule('屏幕颜色').click()
  await line('raw-21').waitFor({ state: 'attached' })
  assert.ok(await rule('模型颜色').isChecked())
  assert.equal(await page.evaluate(() => window.mustNotRun), undefined)
})

test('SPreset-only rules show their source and can be disabled independently of character rules', async (t) => {
  const { panel, button, line } = await setup(t, { SPreset: { RegexBinding: { regexes: [display] } } })
  const group = panel.locator('.regex-card').filter({ hasText: 'Waves' })
  await group.getByText(/SPreset/).waitFor()
  await button('按预设启用', group).click()
  await line('shown-21').waitFor({ state: 'attached' })
  await button('按原卡启用').click()
  const checked = panel.getByLabel('启用规则 · Guide · 卡内示例')
  await checked.waitFor()
  await button('全部停用', group).click()
  await line('raw-21').waitFor({ state: 'attached' })
  assert.ok(await checked.isChecked())
})
