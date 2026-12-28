import assert from 'node:assert/strict'
import { test } from 'node:test'
import { apiFetch, fixture } from './fixture.mjs'

test('Chat regexes support literal, raw and escaped patterns with separate display and prompt replacement macros', async (t) => {
  const { page, post, base } = await fixture(t)
  const actor = await post('/characters', { name: 'A+B' })
  const player = await post('/characters', { name: 'Lin' })
  const chat = await post('/worlds/1/chats', {
    roster: { actors: [actor.id], player: player.id, muted: [] },
    options: {},
    history: [{ mes: 'A+B:12' }, { mes: 'AAAB:23' }]
      .map((line) => JSON.stringify({ name: 'A+B', is_user: false, ...line }))
      .join('\n'),
  })
  const button = (name, root = page) => root.getByRole('button', { name, exact: true })
  const rules = page.locator('#regex')
  const field = (name) => rules.getByLabel(name, { exact: true })
  const visible = (value) => page.locator('#chat .prose').getByText(value, { exact: true }).waitFor()
  await page.goto(base)
  await button('会话菜单').click()
  await button('正则规则').click()
  await button('新建规则').click()
  await field('规则名称').fill('显示')
  await field('匹配表达式').fill('^{{char}}:(?<num>\\d+)$')
  await field('替换为').fill('{{user}} <$<num>> {{char}}')
  const mode = rules.getByRole('combobox', { name: '匹配表达式中的宏' })
  assert.equal(await mode.inputValue(), '0')
  await mode.selectOption('1')
  await button('保存', rules).click()
  await visible('Lin <23> A+B')
  await visible('A+B:12')
  await rules.getByRole('button', { name: /显示.*仅显示/ }).click()
  await mode.selectOption('2')
  await button('保存', rules).click()
  await visible('Lin <12> A+B')
  await visible('AAAB:23')
  await button('新建规则').click()
  await field('规则名称').fill('预览')
  await rules.getByRole('combobox', { name: '应用位置' }).selectOption('context')
  await field('匹配表达式').fill('^{{user}}:(\\d+)$')
  await mode.selectOption('2')
  await field('替换为').fill('{{char}} sees {{match}} and {{reverse::$1}}')
  await button('保存', rules).click()
  await field('启用规则 · 预览').waitFor()
  await button('关闭面板').click()
  await page.locator('.draft').fill('Lin:45')
  await button('写作工具').click()
  await button('预览提示词').click()
  const preview = page.getByRole('dialog', { name: '预览提示词' })
  await preview.getByText('预计输入').waitFor()
  assert.match(await preview.innerText(), /A\+B sees Lin:45 and 54/)
  assert.equal(await page.locator('.draft').inputValue(), 'Lin:45')
  const data = await (await apiFetch(`${base}/api/worlds/1/chats/${chat.id}`)).json()
  assert.deepEqual(
    data.messages.map((m) => m.content),
    ['A+B:12', 'AAAB:23'],
  )
})
