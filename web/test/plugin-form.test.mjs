import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { fixture } from './fixture.mjs'

async function install(root) {
  const dir = join(root, 'studio')
  await mkdir(dir)
  const number = { type: 'number', min: 1, max: 1000 }
  const manifest = {
    apiVersion: 1,
    id: 'studio',
    version: '1',
    name: 'Studio',
    settings: [
      { ...number, key: 'x', label: 'Width', default: 10 },
      { ...number, key: 'y', label: 'Height', default: 20 },
      { key: 'model', type: 'text', label: 'Model', default: 'local' },
      { key: 'fast', type: 'boolean', label: 'Fast', default: false },
      { key: 'slow', type: 'boolean', label: 'Slow', default: false },
      { key: 'detail', type: 'text', label: 'Extra', default: '', when: { fast: true } },
      { key: 'doc', type: 'text', label: 'Document', default: 'one.txt' },
    ],
    resources: {
      document: 'doc',
      file: { extension: '.txt', label: 'File' },
      discover: 'Discover',
      discovery: [{ id: 'models', keys: ['candidates'], inputs: ['x'] }],
      profileSet: { label: 'Profile', keys: ['x', 'y', 'fast'] },
    },
    settingsUI: {
      sections: [
        {
          id: 'main',
          label: 'Parameters',
          collapsible: true,
          defaultOpen: false,
          summary: ['x', 'y'],
          items: [
            {
              type: 'choice',
              control: 'select',
              label: 'Size',
              options: [
                { label: 'Square', values: { x: 12, y: 12 } },
                { label: 'Tall', values: { x: 20, y: 50 } },
              ],
            },
            {
              type: 'row',
              items: [
                {
                  field: 'x',
                  control: 'slider',
                  range: { min: 1, max: 100, step: 1 },
                  actions: [{ operation: 'swap', with: 'y', label: 'Swap' }],
                },
                { field: 'y' },
              ],
            },
            { field: 'model', control: 'combobox', source: 'candidates' },
            {
              type: 'choice',
              label: 'Mode',
              control: 'segmented',
              options: [
                { label: 'Manual', values: { fast: false, slow: false } },
                { label: 'Fast mode', values: { fast: true, slow: false } },
              ],
            },
            { field: 'detail' },
          ],
        },
      ],
    },
    actions: [
      { id: 'run', label: 'Run', placement: 'chat', input: { label: 'Prompt', overrides: ['x', 'y', 'model'] } },
    ],
  }
  await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest))
  await writeFile(
    join(dir, 'index.mjs'),
    `export function activate({action,resource}){
  resource(req=>{
   if(req.op==='list')return {names:['one.txt','two.txt']}
   if(req.op==='write')return {error:req.version==='v1'?'Version conflict':'Missing version'}
   if(req.op==='read')return {text:'file contents',version:'v1'}
   if(req.op==='discover')return {choices:{candidates:['Alpha','Beta'+req.values.x]}}
   return {}
  })
  action('run',({overrides})=>JSON.stringify(overrides))
 }`,
  )
}

test('Native plugin controls share typed drafts, scoped choices, search and per-action bounds', async (t) => {
  const { page, base, post } = await fixture(t, undefined, install)
  await post('/plugins/studio', { enabled: true, revision: 0, values: {} }, 'PUT')
  const actor = await post('/characters', { name: 'Guide' })
  await post('/worlds/1/chats', { roster: { actors: [actor.id], muted: [] }, options: {} })
  await page.goto(base)
  const nav = page.locator('nav').getByRole('button', { name: '插件', exact: true })
  await nav.click()
  const form = page.getByRole('form', { name: 'Studio' })
  const button = (name) => form.getByRole('button', { name, exact: true })
  const width = form.getByRole('spinbutton', { name: 'Width' })
  const search = form.getByRole('searchbox')
  await search.fill('width')
  await width.waitFor()
  await search.fill('')
  assert.equal(await width.count(), 0)
  await form.getByRole('button', { name: /Parameters/ }).click()
  await form.getByLabel('Size').selectOption({ label: 'Tall' })
  assert.equal(await width.inputValue(), '20')
  await button('Swap').click()
  assert.equal(await width.inputValue(), '50')
  assert.equal(await form.getByLabel('Size').inputValue(), '-1')
  await width.fill('200')
  assert.equal(await form.getByRole('slider').inputValue(), '100')
  assert.equal(await width.inputValue(), '200')
  await button('Fast mode').click()
  await form.getByLabel('Extra').waitFor()
  await button('刷新选项').click()
  await form.getByText('当前值未在列表中，已保留手动输入。').waitFor()
  const model = form.getByRole('combobox', { name: 'Model' })
  await model.fill('bet')
  await model.press('ArrowDown')
  await model.press('Enter')
  assert.equal(await model.inputValue(), 'Beta200')
  await form.getByLabel('预设名称').fill('Landscape')
  await button('另存预设').click()
  await form.getByRole('option', { name: 'Landscape' }).waitFor({ state: 'attached' })
  await width.fill('9999')
  await form.getByRole('alert').first().waitFor()
  await form.getByLabel(/Profile/).selectOption({ label: '请选择' })
  await form.getByLabel(/Profile/).selectOption({ label: 'Landscape' })
  await form.locator('.plugin-profiles:enabled').waitFor()
  assert.equal(await width.inputValue(), '200')
  await button('编辑当前文件').click()
  assert.equal(await form.getByLabel('文件内容').inputValue(), 'file contents')
  await button('关闭编辑').click()
  await button('保存修改').click()
  await page.getByText('插件设置已保存', { exact: true }).waitFor()
  const [saved] = await post('/plugins', undefined, 'GET')
  assert.equal(saved.values.x, 200)
  assert.equal(saved.values.y, 20)
  assert.equal(saved.values.fast, true)
  assert.equal(saved.values.model, 'Beta200')
  await nav.click()
  await page.getByRole('button', { name: '会话菜单', exact: true }).click()
  await page.getByRole('button', { name: /Run · Studio/ }).click()
  const dialog = page.getByRole('dialog', { name: /Run · Studio/ })
  await dialog.getByText('仅调整本次参数').click()
  await dialog.getByRole('button', { name: /Parameters/ }).click()
  assert.equal(await dialog.getByRole('button', { name: 'Fast mode' }).count(), 0)
  await dialog.getByRole('button', { name: 'Swap' }).click()
  assert.equal(await dialog.getByRole('spinbutton', { name: 'Width' }).inputValue(), '20')
  assert.equal((await post('/plugins', undefined, 'GET'))[0].values.x, 200)
})

test('File conflicts retain the editor, and importing profiles cannot inject foreign fields', async (t) => {
  const { page, base, post } = await fixture(t, undefined, install)
  await post('/plugins/studio', { enabled: true, revision: 0, values: {} }, 'PUT')
  await post('/worlds/1/chats', { roster: { actors: [], muted: [] }, options: {} })
  await page.goto(base)
  await page.locator('nav').getByRole('button', { name: '插件', exact: true }).click()
  const form = page.getByRole('form', { name: 'Studio' })
  const click = (name) => form.getByRole('button', { name, exact: true }).click()
  const confirm = (name) => page.getByRole('dialog', { name }).locator('button.primary').click()
  const input = form.locator('.plugin-profiles input[type=file]')
  const load = (values) =>
    input.setInputFiles({
      name: 'profile.json',
      mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify({ name: 'Preset', values })),
    })
  await load({ x: 1, y: 2, fast: false, model: 'illegal' })
  await form.getByText('预设格式或字段无效。').waitFor()
  await load({ x: 1, y: 2, fast: false })
  await form.getByText('未保存', { exact: true }).waitFor()
  assert.deepEqual(await post('/plugins/studio/profiles', undefined, 'GET'), [])
  await click('另存预设')
  await form.getByRole('option', { name: 'Preset' }).waitFor({ state: 'attached' })
  await form.getByLabel('预设名称').fill('New')
  await click('重命名预设')
  await confirm('更新预设')
  await form.getByRole('option', { name: 'New' }).waitFor({ state: 'attached' })
  const download = page.waitForEvent('download')
  await click('导出预设')
  assert.equal((await download).suggestedFilename(), 'New.json')
  await click('取消')
  assert.equal((await post('/plugins', undefined, 'GET'))[0].values.x, 10)
  assert.equal((await post('/plugins/studio/profiles', undefined, 'GET'))[0].name, 'New')
  await click('编辑当前文件')
  const text = form.getByLabel('文件内容')
  await text.fill('My changes')
  await click('保存文件')
  await confirm('覆盖文件')
  await form.getByText('Version conflict').waitFor()
  assert.equal(await text.inputValue(), 'My changes')
})

test('Explicit template groups, choice summaries and profile placement follow the same scoped layout', async (t) => {
  const { page, base, post } = await fixture(t, undefined, async (root) => {
    const folder = join(root, 'writer')
    await mkdir(folder)
    const templates = Array.from({ length: 13 }, (_, i) => ({
      key: `entry${i}`,
      type: 'text',
      template: true,
      label: `Template ${i}`,
      default: `Initial ${i}`,
    }))
    const fields = templates.map(({ key }) => ({ field: key }))
    const manifest = {
      apiVersion: 1,
      id: 'writer',
      name: 'Writer',
      version: '1',
      settings: [
        ...templates,
        { key: 'separate', type: 'text', template: true, label: 'Separate text', default: 'Plain' },
        { key: 'a', type: 'boolean', label: 'A', default: false },
        { key: 'b', type: 'boolean', label: 'B', default: false },
      ],
      resources: { profileSet: { label: 'My profiles', keys: ['entry0', 'entry1'] } },
      settingsUI: {
        sections: [
          { id: 'prompts', label: 'Prompts', items: fields, collapsible: true, defaultOpen: false },
          {
            id: 'separate',
            label: 'Separate',
            presentation: 'fields',
            items: [{ field: 'separate' }],
            collapsible: true,
            defaultOpen: false,
          },
          {
            id: 'mode',
            label: 'Policy',
            summary: { choice: 'mode' },
            collapsible: true,
            defaultOpen: false,
            items: [
              {
                id: 'mode',
                type: 'choice',
                control: 'segmented',
                label: 'Mode',
                options: [
                  { label: 'Manual', values: { a: false, b: false } },
                  { label: 'Automatic', values: { a: true, b: false } },
                ],
              },
            ],
          },
          { id: 'library', label: 'Library', collapsible: true, defaultOpen: false, items: [{ type: 'profiles' }] },
        ],
      },
      actions: [
        {
          id: 'run',
          label: 'Write',
          placement: 'chat',
          input: { label: 'Prompt', overrides: ['entry0', 'entry1', 'a'] },
        },
      ],
    }
    await writeFile(join(folder, 'manifest.json'), JSON.stringify(manifest))
    await writeFile(join(folder, 'index.mjs'), "export function activate({action}){ action('run',()=> 'ok') }")
  })
  await post('/plugins/writer', { enabled: true, revision: 0, values: {} }, 'PUT')
  await post('/plugins/writer/profiles', {
    op: 'create',
    name: 'Example',
    values: { entry0: 'First', entry1: 'Second' },
  })
  await post('/worlds/1/chats', { roster: { actors: [], muted: [] }, options: {} })
  await page.goto(base)
  const nav = page.locator('nav').getByRole('button', { name: '插件', exact: true })
  await nav.click()
  const form = page.getByRole('form', { name: 'Writer' })
  const toggle = (scope, name) => scope.getByRole('button', { name: new RegExp(name) }).click()
  const search = form.getByRole('searchbox')
  await form.getByText('Manual', { exact: true }).waitFor()
  await toggle(form, 'Policy')
  await form.getByRole('button', { name: 'Automatic' }).click()
  await toggle(form, 'Policy')
  await form.locator('small').filter({ hasText: 'Automatic' }).waitFor()
  await toggle(form, 'Separate')
  await form.getByRole('textbox', { name: 'Separate text' }).waitFor()
  assert.equal(await form.getByRole('combobox', { name: 'Separate' }).count(), 0)
  await toggle(form, 'Separate')
  await search.fill('Template 12')
  const last = form.getByRole('textbox', { name: 'Template 12', exact: true })
  await last.fill('Changed')
  assert.equal(await form.locator('textarea').count(), 1)
  await form.getByRole('button', { name: '恢复默认模板' }).click()
  assert.equal(await last.inputValue(), 'Initial 12')
  await search.fill('')
  assert.equal(await form.locator('textarea').count(), 0)
  await toggle(form, 'Prompts')
  assert.equal(await form.getByLabel('Prompts').locator('option').count(), 13)
  assert.equal(await form.locator('textarea').count(), 1)
  assert.equal(await form.getByLabel('My profiles').count(), 0)
  await toggle(form, 'Library')
  const library = form.locator('section').filter({ hasText: 'Library' })
  await library.getByLabel('My profiles').selectOption({ label: 'Example' })
  await library.locator('.plugin-profiles:enabled').waitFor()
  assert.equal(await form.getByRole('textbox', { name: 'Template 0', exact: true }).inputValue(), 'First')
  await form.getByRole('button', { name: '保存修改' }).click()
  await page.getByText('插件设置已保存', { exact: true }).waitFor()
  await nav.click()
  await page.getByRole('button', { name: '会话菜单', exact: true }).click()
  await page.getByRole('button', { name: /Write · Writer/ }).click()
  const dialog = page.getByRole('dialog', { name: /Write · Writer/ })
  await dialog.getByText('仅调整本次参数').click()
  await toggle(dialog, 'Prompts')
  assert.equal(await dialog.getByLabel('Prompts').locator('option').count(), 2)
  assert.equal(await dialog.getByText('Automatic', { exact: true }).count(), 0)
  await toggle(dialog, 'Library')
  await dialog.getByLabel('My profiles').waitFor()
  assert.equal(await dialog.getByRole('button', { name: '删除预设' }).count(), 0)
  const template = dialog.getByRole('textbox', { name: 'Template 0', exact: true })
  await template.fill('Temporary')
  const group = dialog.locator('section.plugin-section').filter({ hasText: 'Library' })
  await group.getByRole('button', { name: '还原本组' }).click()
  assert.equal(await template.inputValue(), 'First')
})

test('Lazy profile reads keep unrelated changes and reject a whole patch if a target changed', async (t) => {
  const { page, base, post } = await fixture(t, undefined, install)
  await post('/plugins/studio', { enabled: true, revision: 0, values: {} }, 'PUT')
  const profile = await post('/plugins/studio/profiles', {
    op: 'create',
    name: 'Tall',
    values: { x: 100, y: 110, fast: true },
  })
  await post('/worlds/1/chats', { roster: { actors: [], muted: [] }, options: {} })
  await page.goto(base)
  let loads = 0
  const pending = Promise.withResolvers(),
    gate = Promise.withResolvers()
  await page.route(`**/plugins/studio/profiles/${profile.id}*`, async (route) => {
    loads++
    pending.resolve()
    await gate.promise
    return route.continue()
  })
  await page.locator('nav').getByRole('button', { name: '插件', exact: true }).click()
  const form = page.getByRole('form', { name: 'Studio' })
  await form.getByRole('button', { name: /Parameters/ }).click()
  const profileSelect = form.locator('.plugin-profiles select')
  const width = form.getByRole('spinbutton', { name: 'Width' })
  const height = form.getByRole('spinbutton', { name: 'Height' })
  await profileSelect.locator('option').nth(1).waitFor({ state: 'attached' })
  assert.equal(loads, 0)
  await profileSelect.selectOption(profile.id)
  await pending.promise
  await width.fill('42')
  gate.resolve()
  await form.locator('.plugin-profiles [role=alert]').waitFor()
  assert.equal(await width.inputValue(), '42')
  assert.equal(await height.inputValue(), '20')
  await profileSelect.selectOption(profile.id)
  await form.locator('.plugin-profiles:enabled').waitFor()
  assert.equal(loads, 2)
  assert.equal(await width.inputValue(), '100')
  assert.equal(await height.inputValue(), '110')
})
