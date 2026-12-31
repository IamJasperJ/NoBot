import assert from 'node:assert/strict'
import { test } from 'node:test'
import { apiFetch, fixture } from './fixture.mjs'

test('Completion settings, order choices, block bundles and draft token previews work without sending a model request', async (t) => {
  let calls = 0
  const { page, base, post } = await fixture(t, (_req, res) => {
    calls++
    res.writeHead(500).end()
  })
  await post('/app-settings', { model: 'compatible/rp' }, 'PATCH')
  const card = await post('/characters', { name: 'Kai' })
  const { id } = await post('/worlds/1/chats', { roster: { actors: [card.id], muted: [] }, options: {} })
  const path = `/worlds/1/chats/${id}`
  const get = async (url) => (await apiFetch(`${base}/api${url}`)).json()
  await page.goto(base)
  await page.locator('nav').getByRole('button', { name: '生成设置' }).click()
  const pane = page.locator('.panel.left')
  const text = (name) => pane.getByText(name, { exact: true })
  const click = (name) => pane.getByRole('button', { name, exact: true }).click()
  const upload = async (label, source) =>
    pane
      .getByLabel(label)
      .setInputFiles({ name: 'Import.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(source)) })
  const example = {
    name: 'Manual preset',
    stream_openai: false,
    temperature: 0.4,
    n: 2,
    reasoning_effort: 'medium',
    custom_include_headers: 'do-not-display',
    unknown_field: 'private',
    prompts: [
      { identifier: 'main', content: 'Original' },
      { identifier: 'extra', content: 'Other' },
    ],
    prompt_order: [
      { character_id: 100001, order: [{ identifier: 'chatHistory' }, { identifier: 'main' }] },
      { character_id: 23, order: [{ identifier: 'main' }, { identifier: 'extra' }, { identifier: 'chatHistory' }] },
    ],
  }
  await text('导入与导出').click()
  await upload('导入预设文件', example)
  const choice = pane.getByRole('combobox', { name: '选择提示词顺序' })
  await choice.selectOption('23')
  await text('导入明细').waitFor()
  const report = await pane.locator('.import-report').innerText()
  assert.match(report, /custom_include_headers/)
  assert.match(report, /unknown_field/)
  assert.doesNotMatch(report, /do-not-display/)
  const chat = await get(path)
  const presets = () => get('/prompt-presets')
  const saved = await get(`/prompt-presets/${chat.options.promptPreset}`)
  assert.ok(saved.preset.order.some((p) => p.identifier === 'extra'))
  const count = (await presets()).length
  assert.equal(await pane.getByLabel('向服务端请求流式响应').isChecked(), false)
  await text('补全请求').click()
  assert.equal(await pane.getByLabel('向服务端请求流式响应').count(), 1)
  assert.equal(await pane.getByRole('spinbutton', { name: '单次候选数', exact: true }).inputValue(), '2')
  await pane.getByLabel('保留生成时的提示词正文').check()
  await text('提示词管理').click()
  await text('提示块导入与导出').click()
  await upload('导入提示块', {
    type: 'full',
    version: 1,
    data: {
      prompts: [{ identifier: 'road', name: 'Route', content: 'At the station' }],
      prompt_order: [{ identifier: 'road', enabled: true }],
    },
  })
  await click('合并到当前草稿')
  const row = pane.locator('.prompt-entries li').filter({ hasText: 'Route' })
  await row.waitFor()
  await pane.getByLabel('试算输入').fill('Preview')
  await click('计算各块 Token')
  await row.locator('small').waitFor()
  assert.match(await row.innerText(), /[1-9]\d* t/)
  assert.equal((await presets()).length, count)
  await row.evaluate((el) => el.scrollIntoView({ block: 'end' }))
  await row.dragTo(pane.locator('.prompt-entries li').first())
  await click('保存预设')
  await page.getByText('预设已更新', { exact: true }).waitFor()
  const final = await get(`/prompt-presets/${chat.options.promptPreset}`)
  assert.equal(final.preset.order[0].identifier, 'road')
  assert.equal(final.preset.keepPrompt, true)
  assert.equal(calls, 0)
})

test('Editing a prompt stays beside its row in a long preset through close, switch and save', async (t) => {
  const { page, base, post } = await fixture(t)
  const prompts = Array.from({ length: 80 }, (_, i) => ({
    identifier: `block-${i}`,
    name: `Block ${i}`,
    content: `Text ${i}`,
  }))
  const order = [
    ...prompts.map(({ identifier }) => ({ identifier, enabled: true })),
    { identifier: 'chatHistory', enabled: true },
  ]
  const preset = await post('/prompt-presets/import', {
    source: { name: 'Long preset', prompts, prompt_order: [{ character_id: 100001, order }] },
  })
  const card = await post('/characters', { name: 'Kai' })
  await post('/worlds/1/chats', { roster: { actors: [card.id], muted: [] }, options: { promptPreset: preset.id } })
  await page.goto(base)
  await page.locator('nav').getByRole('button', { name: '生成设置' }).click()
  const pane = page.locator('.panel.left')
  await pane.getByText('提示词管理', { exact: true }).click()
  const button = (name) => pane.getByRole('button', { name, exact: true })
  const scroll = () => pane.locator('.panel-body').evaluate((el) => el.scrollTop)
  const content = pane.getByLabel('提示词内容')
  const block = button('Block 18')
  await block.evaluate((el) => el.scrollIntoView({ block: 'center' }))
  const position = await scroll()
  await block.click()
  assert.equal(await content.inputValue(), 'Text 18')
  assert.equal(await scroll(), position)
  await content.fill('Edited in place')
  assert.equal(await scroll(), position)
  await button('关闭提示词编辑').click()
  assert.equal(await scroll(), position)
  await button('Block 17').click()
  assert.equal(await content.inputValue(), 'Text 17')
  await block.click()
  assert.equal(await content.inputValue(), 'Edited in place')
  const beforeSave = await scroll()
  await button('保存预设').click()
  await page.getByText('预设已更新', { exact: true }).waitFor()
  assert.equal(await scroll(), beforeSave)
  const saved = await (await apiFetch(`${base}/api/prompt-presets/${preset.id}`)).json()
  assert.equal(saved.preset.prompts.find((p) => p.identifier === 'block-18').content, 'Edited in place')
})
