import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { fixture } from './fixture.mjs'

async function demo(root) {
  const dir = join(root, 'journal')
  await mkdir(dir)
  const input = { label: 'Caption', submit: 'Create', overrides: ['width'], sources: ['portrait'] }
  const manifest = {
    apiVersion: 1,
    id: 'journal',
    version: '1',
    name: 'Journal',
    settings: [{ type: 'number', key: 'width', default: 100, label: 'Width', min: 1, max: 1000 }],
    actions: [
      { id: 'generate', label: 'Generate', placement: 'chat', command: 'imagine', input },
      { id: 'attach', label: 'Illustrate', placement: 'message', input },
    ],
  }
  await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest))
  await writeFile(
    join(dir, 'index.mjs'),
    `export function activate({action,saveImage}){
  function draw({input,overrides}){return {text:input+' / '+overrides.width,images:[
    saveImage(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64')),
    saveImage(Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==','base64'))
  ]}}
  action('generate',draw);action('attach',draw)
 }`,
  )
}

test('Plugin commands require confirmation and local illustrations can be revisited independently', async (t) => {
  const { page, base, post } = await fixture(t, undefined, demo)
  const actor = await post('/characters', { name: 'Guide', description: 'Blue coat', greeting: 'A village' })
  await post('/worlds/1/chats', { roster: { actors: [actor.id], muted: [] }, options: {} })
  await post('/plugins/journal', { revision: 0, enabled: true, values: {} }, 'PUT')
  const calls = []
  page.on('request', (r) => {
    if (r.method() === 'POST') calls.push(new URL(r.url()).pathname)
  })
  await page.goto(base)
  const button = (name, scope = page) => scope.getByRole('button', { name, exact: true })
  const draft = page.getByLabel('消息草稿')
  await draft.fill('/imagine sunset')
  await button('发送').click()
  const free = page.getByRole('dialog', { name: 'Generate · Journal' })
  assert.equal(await free.getByLabel('Caption').inputValue(), 'sunset')
  assert.deepEqual(calls, [])
  await button('关闭', free).click()
  const first = page.locator('article[data-id]').first()
  await button('消息操作', first).click()
  await button('Illustrate · Journal').click()
  const pic = page.getByRole('dialog', { name: 'Illustrate · Journal' })
  await pic.getByText('仅调整本次参数').click()
  await pic.getByLabel('Width').fill('640')
  await button('Create', pic).click()
  await pic.getByText('A village / 640').waitFor()
  await button('设为会话背景 2', pic).click()
  await page.getByText('已设置当前会话背景', { exact: true }).waitFor()
  assert(await page.evaluate(() => Object.keys(localStorage).some((k) => k.startsWith('nobot.background.'))))
  await button('添加为消息配图', pic).click()
  await button('下一张配图', first).click()
  await first.getByText('2 / 2').waitFor()
  await page.reload()
  await first.getByText('2 / 2').waitFor()
  await button('移除此配图', first).click()
  await page.getByText('已移除消息配图', { exact: true }).waitFor()
  await first.getByText('2 / 2').waitFor({ state: 'detached' })
  await button('移除此配图', first).click()
  await button('移除此配图', first).waitFor({ state: 'hidden' })
  assert.equal(await page.locator('article[data-id]').count(), 1)
  assert.equal(calls.filter((url) => url.includes('/plugin-actions/')).length, 1)
  assert.equal(calls.filter((url) => url.endsWith('/runs')).length, 0)
})

async function studioPlugin(root) {
  const dir = join(root, 'studio')
  await mkdir(dir)
  const input = {
    label: '画面提示词',
    submit: '开始生成',
    sources: ['portrait'],
    overrides: ['model', 'quality', 'sampler', 'width', 'height'],
  }
  const manifest = {
    apiVersion: 1,
    id: 'studio',
    version: '1.1',
    name: 'Studio',
    settings: [
      {
        key: 'backend',
        section: '服务连接',
        type: 'select',
        label: '生图后端',
        options: ['OpenAI', 'ComfyUI'],
        default: 'OpenAI',
      },
      { key: 'baseUrl', section: '服务连接', type: 'text', label: '服务地址', default: 'https://api.example/v1' },
      { key: 'apiKey', section: '服务连接', type: 'secret', label: 'API 密钥', urlKey: 'baseUrl' },
      {
        key: 'workflow',
        section: '服务连接',
        when: { backend: 'ComfyUI' },
        type: 'text',
        label: '工作流文件',
        default: 'api.json',
      },
      { key: 'model', section: '模型与参数', type: 'text', label: '模型', default: '' },
      {
        key: 'quality',
        section: '模型与参数',
        when: { backend: 'OpenAI' },
        type: 'select',
        label: '画质',
        options: ['auto', 'hd'],
        default: 'auto',
      },
      {
        key: 'sampler',
        section: '模型与参数',
        when: { backend: 'ComfyUI' },
        type: 'text',
        label: '采样器',
        default: 'euler',
      },
      { key: 'width', section: '模型与参数', type: 'number', label: '宽度', default: 512, min: 64, max: 4096 },
      { key: 'height', section: '模型与参数', type: 'number', label: '高度', default: 512, min: 64, max: 4096 },
    ],
    actions: [{ id: 'generate', label: '生成图片', placement: 'chat', input }],
    resources: {
      document: 'workflow',
      discover: '测试连接并读取模型',
      inspect: '检查工作流与映射',
    },
  }
  await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest))
  await writeFile(
    join(dir, 'index.mjs'),
    `export function activate({ config, secret, action, resource }) {
      resource((req) => {
        if (req.op === 'list') return { names: ['api.json', 'portrait.json'] }
        if (req.op === 'discover') return { message: '已连接 ' + config.baseUrl, choices: { model: ['flux-dev.safetensors', 'gpt-image-1'] } }
        if (req.op === 'inspect') return { text: '映射检查通过 · ' + (req.values?.workflow ?? config.workflow) }
        return {}
      })
      action('generate', ({ input, overrides }) => [input, overrides.model, overrides.quality ?? '', secret('apiKey') ? 'authed' : 'anon'].join(' | '))
    }`,
  )
}

test('Conditional settings, secret persistence, inline inspect and shared model choices work cohesively', async (t) => {
  const { page, base, post } = await fixture(t, undefined, studioPlugin)
  const actor = await post('/characters', { name: '林月', description: '银发蓝瞳的旅人', greeting: '你好' })
  await post('/worlds/1/chats', { roster: { actors: [actor.id], muted: [] }, options: {} })
  await page.goto(base)
  const button = (name, scope = page) => scope.getByRole('button', { name, exact: true })
  const pluginsBtn = page.locator('nav').getByRole('button', { name: '插件', exact: true })
  await pluginsBtn.click()
  const form = page.getByRole('form', { name: 'Studio' })
  await form.getByLabel('生图后端').waitFor()
  assert.equal(await form.getByLabel('工作流文件').isVisible(), false)
  assert.equal(await form.getByLabel('画质').isVisible(), true)
  await form.getByLabel('生图后端').selectOption('ComfyUI')
  assert.equal(await form.getByLabel('工作流文件').isVisible(), true)
  assert.equal(await form.getByLabel('画质').isVisible(), false)
  await form.getByLabel('生图后端').selectOption('OpenAI')
  await form.getByLabel('API 密钥').fill('sk-demo-key')
  await form.getByLabel('启用插件').check()
  await button('保存修改', form).click()
  await page.getByText('插件设置已保存', { exact: true }).waitFor()
  assert.equal(await form.getByLabel('API 密钥').inputValue(), '')
  assert.equal(await form.getByLabel('API 密钥').getAttribute('placeholder'), '已保存密钥，留空保留')

  await button('测试连接并读取模型', form).click()
  await form.getByText('已连接 https://api.example/v1').waitFor()
  await pluginsBtn.click()

  await button('会话菜单').click()
  await button('生成图片 · Studio').click()
  const dialog = page.getByRole('dialog', { name: '生成图片 · Studio' })
  const prompt = dialog.getByLabel('画面提示词')
  await prompt.fill('手写草稿')
  await button('人物肖像', dialog).click()
  await dialog.getByText('银发蓝瞳的旅人').waitFor()
  await button('撤回上一步文本', dialog).click()
  assert.equal(await prompt.inputValue(), '手写草稿')
  await dialog.getByText('仅调整本次参数').click()
  assert.equal(await dialog.getByLabel('采样器').count(), 0)
  await dialog.getByRole('combobox', { name: '模型', exact: true }).click()
  await dialog.getByRole('option', { name: 'gpt-image-1' }).click()
  await dialog.getByLabel('画质').selectOption('hd')
  await dialog.getByText('仅调整本次参数 · 已修改 2').waitFor()
  await button('开始生成', dialog).click()
  await dialog.getByText('手写草稿 | gpt-image-1 | hd | authed', { exact: true }).waitFor()
})
