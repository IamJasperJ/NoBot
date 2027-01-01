import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { fixture } from './fixture.mjs'

async function install(root) {
  const dir = join(root, 'controls')
  await mkdir(dir)
  const integer = { type: 'number', min: 0, max: 100, integer: true }
  const dimension = { ...integer, min: 64, max: 2048, default: 512 }
  const settings = [
    { ...integer, key: 'steps', label: 'Steps', default: 30 },
    { key: 'cfg', type: 'number', min: 0, max: 30, default: 5, label: 'CFG' },
    { ...dimension, key: 'width', label: 'Width' },
    { ...dimension, key: 'height', label: 'Height' },
    { ...integer, key: 'second', label: 'Second pass', default: 5 },
    { key: 'custom', type: 'boolean', label: 'Choose model', default: true },
    { key: 'model', type: 'select', label: 'Model', options: ['all', 'small'], default: 'all', when: { custom: true } },
    {
      key: 'quality',
      type: 'select',
      label: 'Quality',
      options: ['auto', 'high', 'low'],
      default: 'high',
      optionRules: [{ when: { model: 'small' }, options: ['auto', 'low'] }],
    },
    { key: 'portrait', type: 'text', label: 'Portrait', template: true, nonBlank: true, default: 'Portrait text' },
    { key: 'prefix', type: 'text', label: 'Prefix', default: 'Paint' },
  ]
  const slider = (field, min, max, step) => ({ field, control: 'slider', range: { min, max, step } })
  const items = [
    slider('steps', 5, 50, 5),
    slider('cfg', 1, 20, 0.5),
    slider('width', 256, 1024, 64),
    slider('height', 256, 1024, 64),
    slider('second', 1, 50, 1),
    { field: 'model' },
    { field: 'quality' },
  ]
  await writeFile(
    join(dir, 'manifest.json'),
    JSON.stringify({
      apiVersion: 1,
      id: 'controls',
      version: '1',
      name: 'Controls',
      settings,
      settingsUI: { sections: [{ id: 'params', label: 'Parameters', collapsible: true, items }] },
      actions: [
        {
          id: 'draw',
          label: 'Draw',
          placement: 'chat',
          input: { label: 'Prompt', submit: 'Create', overrides: settings.map((f) => f.key) },
        },
      ],
    }),
  )
  await writeFile(join(dir, 'index.mjs'), "export function activate({action}) { action('draw', () => 'Created') }")
}

const number = (root, name) => root.getByRole('spinbutton', { name, exact: true })
const dropdown = (root, name) => root.getByRole('combobox', { name, exact: true })
const button = (root, name) => root.getByRole('button', { name, exact: true })
const error = (root, pattern) => root.getByRole('alert').filter({ hasText: pattern }).first().waitFor()

async function validate(root, submit) {
  const steps = number(root, 'Steps')
  await steps.fill('14.5')
  await error(root, /Steps.*请输入整数/)
  assert.equal(await steps.inputValue(), '14.5')
  assert.ok(await submit.isDisabled())
  await steps.fill('75')
  assert.equal(await root.getByRole('slider', { name: 'Steps' }).inputValue(), '50')
  assert.equal(await steps.inputValue(), '75')
  const portrait = root.getByRole('textbox', { name: 'Portrait', exact: true })
  await portrait.fill('  ')
  await error(root, /Portrait.*空白/)
  assert.ok(await submit.isDisabled())
  await portrait.fill('A portrait')
  const model = dropdown(root, 'Model')
  const quality = dropdown(root, 'Quality')
  await model.selectOption('small')
  await error(root, /Quality.*不兼容/)
  assert.ok(await submit.isDisabled())
  assert.equal(await quality.inputValue(), 'high')
  assert.deepEqual(await quality.locator('option:enabled').allTextContents(), ['auto', 'low'])
  await model.selectOption('all')
  assert.equal(await quality.inputValue(), 'high')
  assert.deepEqual(await quality.locator('option:enabled').allTextContents(), ['auto', 'high', 'low'])
  await model.selectOption('small')
  await quality.selectOption('low')
  assert.ok(await submit.isEnabled())
}

test('Global and action settings preserve invalid drafts and filter options without imposing slider steps', async (t) => {
  const { page, base, post } = await fixture(t, undefined, install)
  await post('/worlds/1/chats', { roster: { actors: [], muted: [] }, options: {} })
  await page.goto(base)
  const nav = button(page.locator('nav'), '插件')
  await nav.click()
  const form = page.getByRole('form', { name: 'Controls' })
  await form.getByLabel('启用插件').check()
  const save = button(form, '保存修改')
  await validate(form, save)
  await number(form, 'CFG').fill('5.1')
  await number(form, 'Width').fill('600')
  await number(form, 'Height').fill('600')
  await number(form, 'Second pass').fill('0')
  await form.getByLabel('Prefix', { exact: true }).fill('')
  await save.click()
  await page.getByText('插件设置已保存', { exact: true }).waitFor()
  const [stored] = await post('/plugins', undefined, 'GET')
  assert.deepEqual(stored.values, {
    steps: 75,
    cfg: 5.1,
    width: 600,
    height: 600,
    second: 0,
    custom: true,
    model: 'small',
    quality: 'low',
    prefix: '',
    portrait: 'A portrait',
  })
  await nav.click()
  await button(page, '会话菜单').click()
  await button(page, 'Draw · Controls').click()
  const dialog = page.getByRole('dialog', { name: 'Draw · Controls' })
  await dialog.getByLabel('Prompt', { exact: true }).fill('Sunset')
  await dialog.getByText('仅调整本次参数', { exact: true }).click()
  await dropdown(dialog, 'Model').selectOption('all')
  await dropdown(dialog, 'Quality').selectOption('high')
  const create = button(dialog, 'Create')
  await dialog.getByLabel('Choose model').uncheck()
  assert.equal(await dropdown(dialog, 'Model').count(), 0)
  assert.deepEqual(await dropdown(dialog, 'Quality').locator('option:enabled').allTextContents(), ['auto', 'low'])
  assert.ok(await create.isDisabled())
  await dialog.getByLabel('Choose model').check()
  assert.equal(await dropdown(dialog, 'Model').inputValue(), 'all')
  assert.equal(await dropdown(dialog, 'Quality').inputValue(), 'high')
  assert.ok(await create.isEnabled())
  await validate(dialog, create)
  await create.click()
  await dialog.getByText('Created', { exact: true }).waitFor()
  assert.deepEqual((await post('/plugins', undefined, 'GET'))[0].values, stored.values)
})
