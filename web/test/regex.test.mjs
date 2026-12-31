import assert from 'node:assert/strict'
import { test } from 'node:test'
import { answer } from './confirmation.mjs'
import { fixture } from './fixture.mjs'

async function chat(t, count = 1) {
  const { page, base, post } = await fixture(t)
  const actor = await post('/characters', { name: '阿月' })
  await post('/worlds/1/chats', {
    roster: { actors: [actor.id], muted: [] },
    options: {},
    history: Array.from({ length: count }, (_, i) =>
      JSON.stringify({ name: actor.name, is_user: false, mes: `raw-${i}` }),
    ).join('\n'),
  })
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', {
      value: {
        writeText: async (text) => {
          window.copiedText = text
        },
      },
    })
  })
  await page.goto(base)
  const button = (name) => page.getByRole('button', { name, exact: true })
  const open = async () => {
    await button('会话菜单').click()
    await button('正则规则').click()
  }
  const pane = page.locator('#regex')
  const field = (name) => pane.getByLabel(name, { exact: true })
  async function add(name, scope, role, replacement) {
    await button('新建规则').click()
    await field('规则名称').fill(name)
    await pane.getByRole('combobox', { name: '应用位置' }).selectOption(scope)
    await pane.getByRole('combobox', { name: '消息来源' }).selectOption(role)
    await field('匹配表达式').fill('raw-(\\d+)')
    await field('替换为').fill(replacement)
    await pane.getByRole('button', { name: '保存', exact: true }).click()
    await field(`启用规则 · ${name}`).waitFor()
  }
  return { page, button, open, pane, field, add }
}

test('A world info rule is context-only, retains depth limits and cannot change visible dialogue', async (t) => {
  const { page, button, open, pane, field } = await chat(t)
  await open()
  await button('新建规则').click()
  await field('规则名称').fill('Book test')
  await pane.getByRole('combobox', { name: '消息来源' }).selectOption('world')
  const scope = pane.getByRole('combobox', { name: '应用位置' })
  assert.equal(await scope.inputValue(), 'context')
  assert.ok(await scope.isDisabled())
  await field('最小深度').fill('2')
  await field('最大深度').fill('4')
  await field('匹配表达式').fill('raw')
  await field('替换为').fill('changed')
  await pane.getByRole('button', { name: '保存', exact: true }).click()
  await pane.getByRole('button', { name: /Book test/ }).click()
  assert.equal(await field('最小深度').inputValue(), '2')
  assert.equal(await field('最大深度').inputValue(), '4')
  await page.locator('#chat .prose').getByText('raw-0', { exact: true }).waitFor()
})

test('Editing and disabling display rules refreshes loaded pages while editing and copying use originals', async (t) => {
  const { page, button, open, pane, field, add } = await chat(t, 62)
  const rows = page.locator('article[data-id]')
  const line = (value) => rows.locator('.prose').getByText(value, { exact: true })
  await button('加载更早的消息').click()
  await line('raw-0').waitFor()
  await open()
  await add('显示编号', 'display', 'assistant', '编号$1')
  await line('编号0').waitFor()
  await line('编号61').waitFor()
  await pane.getByRole('button', { name: /显示编号/ }).click()
  await pane.getByRole('textbox', { name: '替换为' }).fill('内容$1')
  await pane.getByRole('button', { name: '保存', exact: true }).click()
  await line('内容0').waitFor()
  await button('关闭面板').click()
  await rows.first().getByRole('button', { name: '消息操作' }).click()
  await button('复制正文').click()
  assert.equal(await page.evaluate(() => window.copiedText), 'raw-0')
  await rows.first().getByRole('button', { name: '编辑消息' }).click()
  const editor = page.getByRole('textbox', { name: '编辑消息', exact: true })
  assert.equal(await editor.inputValue(), 'raw-0')
  await editor.fill('raw-200')
  await editor.press('Control+Enter')
  await line('内容200').waitFor()
  await open()
  await field('启用规则 · 显示编号').click()
  await line('raw-200').waitFor()
  await line('raw-61').waitFor()
  assert.equal(await rows.count(), 62)
  await pane.getByRole('button', { name: /显示编号/ }).click()
  const remove = pane.getByRole('button', { name: '删除', exact: true })
  await remove.click()
  const title = '删除正则规则 · 显示编号'
  assert.match(await answer(page, title, '取消'), /保留消息原文/)
  assert.equal(await pane.getByRole('textbox', { name: '替换为' }).inputValue(), '内容$1')
  await remove.click()
  await answer(page, title, '删除')
  await button('新建规则').waitFor()
  assert.equal(await field('启用规则 · 显示编号').count(), 0)
})

test('Context-only rules affect prompt preview and never replace the visible message or the draft', async (t) => {
  const { page, button, open, add } = await chat(t)
  await open()
  await add('模型编号', 'context', 'both', '模型$1')
  await button('关闭面板').click()
  const draft = page.locator('.draft')
  await draft.fill('raw-67')
  await button('写作工具').click()
  await button('预览提示词').click()
  const preview = page.getByRole('dialog', { name: '预览提示词' })
  await preview.getByText('预计输入').waitFor()
  const text = await preview.innerText()
  assert.match(text, /模型0/)
  assert.match(text, /模型67/)
  assert.doesNotMatch(text, /raw-/)
  await button('关闭').click()
  assert.equal(await page.locator('#chat .prose').innerText(), 'raw-0')
  assert.equal(await draft.inputValue(), 'raw-67')
})
