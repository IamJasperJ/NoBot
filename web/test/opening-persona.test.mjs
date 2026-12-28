import assert from 'node:assert/strict'
import { test } from 'node:test'
import { apiFetch, fixture } from './fixture.mjs'

test('Opening previews change with the chosen player and commit that identity for this chat only', async (t) => {
  const { page, base, post } = await fixture(t)
  const actor = await post('/characters', {
    name: 'Kai',
    greeting: '{{char}} greets {{user}}',
    alternateGreetings: ['<User> greets {{char}}.'],
  })
  const one = await post('/characters', { name: 'Lin' })
  const two = await post('/characters', { name: 'Lee' })
  await post('/app-settings', { defaultPersona: two.id }, 'PATCH')
  await post(`/worlds/1/cast/${actor.id}/persona`, { player: one.id, revision: 0 }, 'PUT')
  await page.goto(base)
  const button = (name) => page.getByRole('button', { name, exact: true })
  await page.locator('nav').getByRole('button', { name: '角色管理' }).click()
  await button('新对话 · Kai').click()
  const dialog = page.getByRole('dialog', { name: '选择新对话的开场白' })
  const persona = dialog.getByRole('combobox', { name: '本次对话的人设' })
  const preview = dialog.locator('.greeting-preview')
  assert.equal(await persona.inputValue(), one.id)
  assert.equal(await preview.textContent(), 'Kai greets Lin')
  await dialog.getByRole('combobox', { name: '选择开场白' }).selectOption('1')
  await persona.selectOption('')
  await preview.filter({ hasText: 'User greets Kai.' }).waitFor()
  await dialog.getByText(/未选择人设/).waitFor()
  await persona.selectOption(two.id)
  await preview.filter({ hasText: 'Lee greets Kai.' }).waitFor()
  await button('开始对话').click()
  await page.locator('#chat article').filter({ hasText: 'Lee greets Kai.' }).waitFor()
  const { chat } = await (await apiFetch(`${base}/api/resume`)).json()
  assert.equal(chat.members.find((m) => m.controller === 'human').characterId, two.id)
  const binding = await (await apiFetch(`${base}/api/worlds/1/cast/${actor.id}/persona`)).json()
  assert.equal(binding.player, one.id)
})

test('An empty persona macro still offers player selection or an explicitly blank chat', async (t) => {
  const { page, base, post } = await fixture(t)
  await post('/characters', { name: 'Guide', greeting: '{{persona}}' })
  const persona = await post('/characters', { name: 'Traveler', description: 'Lost in the forest.' })
  await page.goto(base)
  await page.locator('nav').getByRole('button', { name: '角色管理' }).click()
  await page.getByRole('button', { name: '新对话 · Guide' }).click()
  const dialog = page.getByRole('dialog', { name: '选择新对话的开场白' })
  const select = dialog.getByRole('combobox', { name: '本次对话的人设' })
  await dialog.getByText('当前人设下没有可用的开场白。').waitFor()
  await select.selectOption(persona.id)
  await dialog.getByText('Lost in the forest.', { exact: true }).waitFor()
  await select.selectOption('')
  const created = page.waitForResponse(
    (r) => r.request().method() === 'POST' && r.url().endsWith('/api/worlds/1/chats'),
  )
  await dialog.getByRole('button', { name: '创建空白对话' }).click()
  const response = await created
  assert.equal(response.status(), 201)
  assert.equal(response.request().postDataJSON().greeting, null)
  const { chat } = await (await apiFetch(`${base}/api/resume`)).json()
  assert.equal(chat.messages.length, 0)
  assert.equal(
    chat.members.some((member) => member.controller === 'human'),
    false,
  )
})
