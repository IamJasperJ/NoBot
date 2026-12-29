import assert from 'node:assert/strict'
import { test } from 'node:test'
import { apiFetch, fixture } from './fixture.mjs'

test('A preset round trip keeps inactive layouts and includes scripts only for the chosen download', async (t) => {
  const { page, base, post } = await fixture(t)
  const source = {
    name: 'Two layouts',
    temperature: 0.35,
    world_info_settings: {
      world_info_depth: 11,
      world_info_budget: 12,
      world_info_recursive: false,
      world_info_match_whole_words: false,
    },
    main_prompt: 'Guide',
    custom_url: 'example-private',
    prompt_order: [
      { character_id: 100001, order: [{ identifier: 'chatHistory' }, { identifier: 'main' }] },
      { character_id: 23, order: [{ identifier: 'main' }, { identifier: 'chatHistory' }] },
    ],
    extensions: {
      tavern_helper: {
        scripts: [{ type: 'script', name: 'Sample', content: 'window.exampleMarker = true', enabled: true }],
      },
    },
  }
  const { id } = await post('/prompt-presets/import', { source, orderId: '23' })
  await post('/worlds/1/chats', { roster: { actors: [], muted: [] }, options: { promptPreset: id } })
  await page.goto(base)
  await page.locator('nav').getByRole('button', { name: '生成设置' }).click()
  const pane = page.locator('.panel.left')
  const click = (name) => pane.getByRole('button', { name, exact: true }).click()
  async function download(label) {
    const next = page.waitForEvent('download')
    await click(label)
    const body = await new Response(await (await next).createReadStream()).text()
    assert.doesNotMatch(body, /example-private/)
    return JSON.parse(body)
  }
  await click('导出预设')
  const include = pane.getByRole('checkbox', { name: /导出时包含助手脚本/ })
  assert.equal(await include.isChecked(), false)
  const share = await download('导出兼容聊天补全预设')
  assert.equal(share.extensions?.tavern_helper, undefined)
  assert.partialDeepStrictEqual(share.world_info_settings, source.world_info_settings)
  assert.deepEqual(
    share.prompt_order.map((o) => o.character_id),
    [100001, 23],
  )
  assert.deepEqual(
    share.prompt_order[0].order.map((o) => o.identifier),
    ['main', 'chatHistory'],
  )
  assert.deepEqual(
    share.prompt_order[1].order.map((o) => o.identifier),
    ['chatHistory', 'main'],
  )
  await include.check()
  const full = await download('下载 JSON')
  assert.equal(full.scripts.length, 1)
  assert.equal(full.orderProfiles.active, 1)
  assert.equal(await include.isChecked(), false)
  await pane.getByLabel('导入预设文件').setInputFiles({
    name: 'renamed.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(full)),
  })
  await page.getByText('预设已导入并启用', { exact: true }).waitFor()
  const restored = (await (await apiFetch(`${base}/api/resume`)).json()).chat.options.promptPreset
  assert.notEqual(restored, id)
  const body = await (await apiFetch(`${base}/api/prompt-presets/${restored}`)).json()
  assert.equal(body.scripts, 1)
  assert.equal(body.preset.name, source.name)
  assert.equal(body.preset.scanDepth, 11)
  assert.equal(body.preset.loreBudgetPercent, 12)
  assert.doesNotMatch(JSON.stringify(body), /exampleMarker/)
  await click('导出预设')
  await include.check()
  const exported = await download('导出兼容聊天补全预设')
  assert.deepEqual(exported.extensions.tavern_helper, source.extensions.tavern_helper)
  assert.deepEqual(exported.prompt_order, share.prompt_order)
  const applied = page.waitForResponse((r) => r.url().endsWith('/api/prompt-presets/import') && r.status() === 201)
  await pane.getByLabel('导入预设文件').setInputFiles({
    name: 'compatible.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(exported)),
  })
  const back = await (await applied).json()
  assert.equal(back.orderId, '23')
  assert.deepEqual(back.preset.order, body.preset.order)
  await pane
    .getByRole('combobox', { name: '本会话预设' })
    .locator(`option[value="${back.id}"]`)
    .waitFor({ state: 'attached' })
  assert.equal(await pane.getByRole('combobox', { name: '选择提示词顺序' }).count(), 0)
})

test('A stale draft can be downloaded and saved separately without borrowing newer attachments', async (t) => {
  const { page, base, post } = await fixture(t)
  const source = {
    name: 'Two editors',
    main_prompt: 'Original',
    temperature: 0.5,
    prompt_order: [
      { character_id: 100001, order: [{ identifier: 'main' }, { identifier: 'chatHistory' }] },
      { character_id: 23, order: [{ identifier: 'chatHistory' }] },
    ],
    extensions: {
      tavern_helper: {
        scripts: [{ type: 'script', enabled: true, name: 'Private', content: 'window.exampleMarker=true' }],
      },
    },
  }
  const saved = await post('/prompt-presets/import', { source })
  const path = `/prompt-presets/${saved.id}`
  await post('/worlds/1/chats', { roster: { actors: [], muted: [] }, options: { promptPreset: saved.id } })
  await page.goto(base)
  const panel = page.locator('.panel.left')
  const click = (name) => panel.getByRole('button', { name, exact: true }).click()
  const open = () => page.locator('nav').getByRole('button', { name: '生成设置' }).click()
  await open()
  await panel.getByRole('spinbutton', { name: '温度', exact: true }).fill('0.67')
  await open()
  await post(path, { revision: saved.revision, preset: { ...saved.preset, name: 'New version' } }, 'PUT')
  await open()
  await panel.getByText('预设已在别处更改。另存草稿不含脚本和备用顺序。').waitFor()
  const exports = []
  page.on('request', (r) => {
    if (r.url().endsWith('/export')) exports.push(r.url())
  })
  await click('导出预设')
  assert.equal(await panel.getByRole('checkbox', { name: /导出时包含助手脚本/ }).count(), 0)
  const dl = page.waitForEvent('download')
  await click('下载本地草稿（不含脚本和备用顺序）')
  const file = JSON.parse(await new Response(await (await dl).createReadStream()).text())
  assert.equal(file.name, 'Two editors')
  assert.equal(file.generation.temperature, 0.67)
  assert.doesNotMatch(JSON.stringify(file), /exampleMarker|scripts|orderProfiles|copyFrom/)
  assert.deepEqual(exports, [])
  await panel.getByLabel('副本名称').fill('Recovered')
  await click('仅另存草稿并启用')
  await page.getByText('副本已保存并启用').waitFor()
  const copy = (await (await apiFetch(`${base}/api/resume`)).json()).chat.options.promptPreset
  assert.notEqual(copy, saved.id)
  const record = await (await apiFetch(`${base}/api/prompt-presets/${copy}`)).json()
  assert.equal(record.scripts, 0)
  assert.equal(record.preset.generation.temperature, 0.67)
  const original = await (await apiFetch(`${base}/api${path}`)).json()
  assert.equal(original.preset.name, 'New version')
  assert.equal(original.preset.generation.temperature, 0.5)
  assert.equal(original.scripts, 1)
})
