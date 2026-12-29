import assert from 'node:assert/strict'
import { test } from 'node:test'
import { answer } from './confirmation.mjs'
import { apiFetch, fixture } from './fixture.mjs'

async function setup(t, inherit = false) {
  const { base, page, post } = await fixture(t)
  const get = async (path) => (await apiFetch(`${base}/api${path}`)).json()
  const preset = (name) => post('/prompt-presets/import', { source: { name, main_prompt: name } })
  const source = await preset('Sunrise')
  const target = await preset('Sunset')
  if (inherit) {
    const { world } = await get('/worlds/1')
    await post('/worlds/1/prompt-preset', { preset: source.id, updatedAt: world.updatedAt }, 'PUT')
  }
  const card = await post('/characters', { name: 'Guide', greeting: 'Welcome' })
  const chat = await post('/worlds/1/chats', {
    roster: { actors: [card.id], muted: [] },
    options: { promptPreset: inherit ? null : source.id },
  })
  await page.goto(base)
  await page.locator('nav').getByRole('button', { name: '生成设置' }).click()
  const panel = page.locator('#gen')
  const button = (name) => panel.getByRole('button', { name, exact: true })
  const binding = panel.getByRole('combobox', { name: '本会话预设' })
  const remove = button('删除预设')
  const dialog = page.getByRole('dialog', { name: '删除预设 · Sunrise' })
  const replacement = dialog.getByRole('combobox', { name: '替换为' })
  return {
    page,
    button,
    binding,
    remove,
    dialog,
    replacement,
    source,
    target,
    get,
    chat: () => get(`/worlds/1/chats/${chat.id}`),
  }
}

test('Removing the current preset lets the user cancel or redirect the chat without losing history', async (t) => {
  const { binding, remove, dialog, replacement, source, target, chat, get } = await setup(t)
  const before = await chat()
  assert.equal(await binding.inputValue(), source.id)
  await remove.click()
  assert.equal(await replacement.inputValue(), '')
  assert.equal(await replacement.locator(`option[value="${source.id}"]`).count(), 0)
  await replacement.selectOption(target.id)
  await dialog.getByRole('button', { name: '取消' }).click()
  await dialog.waitFor({ state: 'detached' })
  assert.equal((await chat()).options.promptPreset, source.id)
  assert.equal((await get(`/prompt-presets/${source.id}`)).id, source.id)

  await remove.click()
  assert.equal(await replacement.inputValue(), '')
  await replacement.selectOption(target.id)
  await dialog.getByRole('button', { name: '永久删除' }).click()
  await binding.locator(`option[value="${target.id}"]:checked`).waitFor({ state: 'attached' })
  await binding.locator(`option[value="${source.id}"]`).waitFor({ state: 'detached' })
  const after = await chat()
  assert.equal(after.options.promptPreset, target.id)
  assert.deepEqual(after.messages, before.messages)
  assert.equal(
    (await get('/prompt-presets')).some((p) => p.id === source.id),
    false,
  )
})

test('System replacement preserves inheritance, protects built-ins and skips replacement for unused presets', async (t) => {
  const { page, button, binding, remove, replacement, target, chat, get } = await setup(t, true)
  await remove.click()
  assert.equal(await replacement.inputValue(), '')
  await answer(page, '删除预设 · Sunrise', '永久删除')
  await binding.locator('option:checked').filter({ hasText: 'Classic' }).waitFor({ state: 'attached' })
  assert.equal(await binding.inputValue(), '')
  assert.equal((await chat()).options.promptPreset, null)
  assert.equal((await get('/worlds/1')).promptPreset, 'tavern')
  assert.ok(await remove.isDisabled())

  await button('管理预设').click()
  await button('删除').click()
  const dialog = page.getByRole('dialog', { name: '删除预设 · Sunset' })
  await dialog.getByRole('button', { name: '永久删除', disabled: false }).waitFor()
  assert.equal(await dialog.getByRole('combobox', { name: '替换为' }).count(), 0)
  await answer(page, '删除预设 · Sunset', '永久删除')
  await binding.locator(`option[value="${target.id}"]`).waitFor({ state: 'detached' })
  assert.equal(
    (await get('/prompt-presets')).some((p) => p.id === target.id),
    false,
  )
})
