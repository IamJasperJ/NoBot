import assert from 'node:assert/strict'
import { test } from 'node:test'
import { apiFetch, fixture } from './fixture.mjs'

test('Sampler values, prompt blocks and lore scanning survive drawer changes and feed the actual preview', async (t) => {
  const { page, base, post } = await fixture(t)
  await post('/app-settings', { model: 'compatible/test' }, 'PATCH')
  const card = await post('/characters', { name: 'Dana' })
  const { id } = await post('/worlds/1/chats', { roster: { actors: [card.id], muted: [] }, options: {} })
  const path = `/worlds/1/chats/${id}`
  const get = async (url) => (await apiFetch(`${base}/api${url}`)).json()
  await page.goto(base)
  const open = () => page.locator('nav').getByRole('button', { name: '生成设置' }).click()
  const panel = page.locator('.panel.left')
  const number = (name) => panel.getByRole('spinbutton', { name, exact: true })
  await open()
  await number('温度').fill('0')
  await open()
  await open()
  assert.equal(await number('温度').inputValue(), '0')
  await panel.getByText('高级采样', { exact: true }).click()
  await panel.getByRole('combobox', { name: '采样模式' }).selectOption('extended')
  for (const [key, value] of Object.entries({
    最大回复: 1024,
    上下文长度: 24576,
    'Top P': 0.95,
    'Top K': 42,
    'Top A': 0.02,
    'Min P': 0.05,
    频率惩罚: -0.5,
    存在惩罚: 0.7,
    重复惩罚: 1.05,
    随机种子: 0,
  })) {
    await number(key).fill(String(value))
  }
  await panel.getByLabel('保留角色名称前缀').uncheck()
  await panel.getByLabel('允许模型代替用户发言').uncheck()
  await panel.getByLabel('停止序列 2').fill('\nNext:')
  for (let i = 3; i <= 6; i++) await panel.getByLabel(`停止序列 ${i}`, { exact: true }).fill(`<${i}>`)
  await panel.getByText('角色与群聊', { exact: true }).click()
  await panel.getByLabel('优先保留对话示例').check()
  await panel.getByText('格式与模板', { exact: true }).click()
  await panel.getByLabel('单聊开场标记').fill('A short prelude.')
  await panel.getByText('世界书扫描', { exact: true }).click()
  await number('扫描深度').fill('6')
  await number('上下文占比（%）').fill('12.5')
  await panel.getByText('提示词管理', { exact: true }).click()
  await panel.getByRole('button', { name: '添加提示块' }).click()
  await panel.getByLabel('提示块名称').fill('Direction')
  await panel.getByLabel('提示词内容').fill('The lantern is lit.')
  await panel.getByLabel('插入位置').selectOption('depth')
  await number('深度').fill('1')
  await number('同深度顺序').fill('65')
  await panel.getByLabel('普通回复').check()
  await panel.getByLabel('锁定，禁止覆盖').check()
  await panel.getByLabel('副本名称').fill('Test scene')
  await panel.getByRole('button', { name: '另存并启用' }).click()
  await page.getByText('副本已保存并启用').waitFor()
  const { options, cursor } = await get(path)
  const { preset } = await get(`/prompt-presets/${options.promptPreset}`)
  assert.equal(preset.completion.allowActorName, false)
  assert.equal(preset.completion.allowUserName, false)
  assert.deepEqual(preset.generation, {
    contextWindow: 24576,
    maxTokens: 1024,
    temperature: 0,
    topP: 0.95,
    topK: 42,
    topA: 0.02,
    minP: 0.05,
    frequencyPenalty: -0.5,
    presencePenalty: 0.7,
    repetitionPenalty: 1.05,
    seed: 0,
    stop: ['\nNext:', '<3>', '<4>', '<5>', '<6>'],
  })
  assert.equal(preset.samplingMode, 'extended')
  assert.equal(preset.pinExamples, true)
  assert.equal(preset.scanDepth, 6)
  assert.equal(preset.loreBudgetPercent, 12.5)
  const block = preset.prompts.find((p) => p.name === 'Direction')
  assert.equal(block.depth, 1)
  assert.equal(block.order, 65)
  assert.deepEqual(block.triggers, ['ask'])
  assert.equal(block.forbidOverrides, true)
  const preview = await post(`${path}/prompt-preview`, {
    revision: cursor.revision,
    operation: { type: 'ask', text: 'Hello' },
  })
  assert.deepEqual(preview.unsupportedGeneration, [])
  assert.deepEqual(preview.stopUsage, { local: 5, sent: 4 })
  assert.deepEqual(preview.requestParams.stop, preset.generation.stop.slice(0, 4))
  assert.equal(preview.budget.window, 24576)
  assert.equal(preview.budget.output, 1024)
  assert.match(JSON.stringify(preview.messages), /A short prelude\./)
  assert.match(JSON.stringify(preview.messages), /The lantern is lit\./)
})

test('Import automatically applies sampler values and exports them with the preset', async (t) => {
  const { page, base } = await fixture(t)
  await page.goto(base)
  await page.locator('nav').getByRole('button', { name: '生成设置' }).click()
  const panel = page.locator('.panel.left')
  await panel.getByText('导入与导出', { exact: true }).click()
  const source = {
    name: 'Imported precision',
    top_k: 12,
    top_a: 0,
    repetition_penalty: 1,
    temperature: 0.35,
    prompts: [{ identifier: 'main', content: 'Imported.' }],
  }
  // Hold the refresh so an early success notice cannot disguise the previous preset's values.
  const ready = Promise.withResolvers()
  const refresh = page.waitForRequest('**/api/worlds/1')
  await page.route(
    '**/api/worlds/1',
    async (route) => {
      await ready.promise
      await route.continue()
    },
    { times: 1 },
  )
  await panel
    .getByLabel('导入预设文件')
    .setInputFiles({ name: 'sample.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(source)) })
  const notice = page.getByText('预设已导入并启用')
  try {
    await refresh
    assert.equal(await notice.isVisible(), false)
  } finally {
    ready.resolve()
  }
  await notice.waitFor()
  assert.equal(await panel.getByRole('spinbutton', { name: '温度', exact: true }).inputValue(), '0.35')
  await panel.getByText('高级采样', { exact: true }).click()
  assert.equal(await panel.getByRole('spinbutton', { name: 'Top K', exact: true }).inputValue(), '12')
  assert.equal(await panel.getByRole('spinbutton', { name: 'Top A', exact: true }).inputValue(), '0')
  assert.equal(await panel.getByRole('spinbutton', { name: '重复惩罚', exact: true }).inputValue(), '1')
  await panel.getByText('当前模型不采用').first().waitFor()
  await panel.getByText('导入与导出', { exact: true }).click()
  const download = page.waitForEvent('download')
  await panel.getByRole('button', { name: '导出预设' }).click()
  const file = await download
  const stream = await file.createReadStream()
  const text = await new Response(stream).text()
  const preset = JSON.parse(text)
  assert.equal(preset.name, source.name)
  assert.equal(preset.generation.topK, source.top_k)
  assert.equal(preset.prompts.find((p) => p.identifier === 'main').content, 'Imported.')
})
test('Formatting and docked generation settings edit the same unsaved preset', async (t) => {
  const { page, base, post } = await fixture(t)
  await post('/app-settings', { model: 'compatible/test' }, 'PATCH')
  await post('/worlds/1/chats', { roster: { actors: [], muted: [] }, options: {} })
  await page.goto(base)
  const nav = (name) => page.locator('nav').getByRole('button', { name, exact: true })
  const main = page.getByRole('textbox', { name: '主提示词', exact: true })
  await nav('生成设置').click()
  await page.getByRole('button', { name: '固定面板' }).click()
  await page.getByRole('spinbutton', { name: '最大回复' }).fill('950')
  await nav('回复格式').click()
  await main.fill('Shared draft')
  assert.equal(await page.locator('aside').count(), 1)
  await nav('回复格式').click()
  await page.getByText('快速提示词编辑', { exact: true }).click()
  assert.equal(await main.inputValue(), 'Shared draft')
  assert.equal(await page.getByRole('spinbutton', { name: '最大回复' }).inputValue(), '950')
  await nav('回复格式').click()
  assert.equal(await main.inputValue(), 'Shared draft')
})

test('The preset editor and lore settings share one body per version, including after a second tab edits it', async (t) => {
  const { page, base, post } = await fixture(t)
  const saved = await post('/prompt-presets/import', { source: { main_prompt: 'Role.' }, name: 'Reference' })
  const actor = await post('/characters', { name: 'Guide', greeting: 'Hello' })
  await post('/worlds/1/chats', { roster: { actors: [actor.id], muted: [] }, options: { promptPreset: saved.id } })
  const path = `/prompt-presets/${saved.id}`
  const reads = []
  page.on('request', (r) => {
    if (r.method() === 'GET' && r.url() === `${base}/api${path}`) reads.push(r)
  })
  const nav = (name) => page.locator('nav').getByRole('button', { name, exact: true }).click()
  const scan = page.getByText('预设总预算与扫描', { exact: true })
  await page.goto(base)
  await nav('世界书')
  await scan.waitFor()
  assert.equal(reads.length, 0)
  await scan.click()
  await page
    .locator('.lore-book')
    .getByText(/Reference · 扫描深度/)
    .waitFor()
  assert.equal(reads.length, 1)
  await nav('信息追踪')
  await nav('生成设置')
  await page.getByRole('spinbutton', { name: '温度', exact: true }).waitFor()
  assert.equal(reads.length, 1)
  await nav('生成设置')
  await post(
    path,
    { revision: saved.revision, preset: { ...saved.preset, name: 'Updated reference', scanDepth: 42 } },
    'PUT',
  )
  await nav('世界书')
  await scan.click()
  await page
    .locator('.lore-book')
    .getByText(/Updated reference · 扫描深度 42/)
    .waitFor()
  assert.equal(reads.length, 2)
})
