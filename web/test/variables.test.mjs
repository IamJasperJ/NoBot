import assert from 'node:assert/strict'
import { test } from 'node:test'
import { answer } from './confirmation.mjs'
import { apiFetch, fixture } from './fixture.mjs'

test('Chat variables edit shared and private values without exposing another speaker’s value in prompt previews', async (t) => {
  const { page, base, post } = await fixture(t)
  const actors = await Promise.all(
    ['月', '云'].map((name) =>
      post('/characters', { name, description: 'Weather={{getvar::weather}}. Mood={{getprivate::mood}}.' }),
    ),
  )
  const chat = await post('/worlds/1/chats', { roster: { actors: actors.map((a) => a.id), muted: [] }, options: {} })
  const path = `/worlds/1/chats/${chat.id}`
  await page.goto(base)
  const button = (name) => page.getByRole('button', { name, exact: true })
  await button('会话菜单').click()
  await button('会话变量').click()
  const panel = page.locator('aside.panel')
  assert.equal(await panel.getByLabel('允许 AI 通过工具写入变量').isChecked(), false)
  await button('添加变量').click()
  await panel.getByLabel('变量名').fill('weather')
  await panel.getByLabel('变量值').fill('rain')
  await button('保存').click()
  await panel.getByText('rain', { exact: true }).waitFor()
  await button('添加变量').click()
  await panel.getByLabel('变量名').fill('weather')
  assert.equal(await button('保存').isDisabled(), true)
  await button('取消').click()
  await panel.getByLabel('变量范围').selectOption(actors[0].id)
  await panel.getByText('模板宏和变量指令').click()
  const command = panel.getByLabel('变量指令', { exact: true })
  await command.fill('/ask should never send')
  assert.equal(await button('执行变量指令').isDisabled(), true)
  await command.fill('/setvar name="月" mood calm')
  await button('执行变量指令').click()
  await panel.getByText('calm', { exact: true }).waitFor()
  const { cursor, members, messages } = await (await apiFetch(`${base}/api${path}`)).json()
  assert.equal(messages.length, 0)
  for (const member of members) {
    const preview = await post(`${path}/prompt-preview`, {
      revision: cursor.revision,
      operation: { type: 'ask', target: member.id, text: 'go' },
    })
    const wire = JSON.stringify(preview.messages)
    assert.match(wire, /Weather=rain/)
    assert.equal(wire.includes('Mood=calm'), member.characterId === actors[0].id)
  }
  await panel.getByRole('button', { name: '删除', exact: true }).click()
  assert.match(await answer(page, '删除变量 · mood', '删除'), /角色私有 · 月/)
  await panel.getByText('calm', { exact: true }).waitFor({ state: 'detached' })
  const saved = await (await apiFetch(`${base}/api${path}/variables`)).json()
  assert.deepEqual(saved.entries, [{ characterId: null, name: 'weather', value: 'rain' }])
})
test('World variables validate nested JSON and preserve typed values across edits', async (t) => {
  const { base, page, post } = await fixture(t)
  const a = await post('/characters', { name: 'A', greeting: 'hello' })
  const chat = await post('/worlds/1/chats', { roster: { actors: [a.id], muted: [] }, options: {} })
  await page.goto(base)
  const button = (name) => page.getByRole('button', { name, exact: true })
  await button('会话菜单').click()
  await button('会话变量').click()
  const panel = page.locator('#variables')
  await panel.getByLabel('变量范围').selectOption('world')
  await button('添加变量').click()
  await panel.getByLabel('变量名').fill('hero')
  await panel.getByLabel('结构化 JSON').check()
  await panel.getByLabel('变量值').fill('{"hp":')
  assert.ok(await button('保存').isDisabled())
  await panel.getByLabel('变量值').fill('{"hp":22,"tags":["x"]}')
  await button('保存').click()
  await panel.getByText('hero', { exact: true }).click()
  assert.ok(await panel.getByLabel('结构化 JSON').isChecked())
  const snapshot = await (await apiFetch(`${base}/api/worlds/1/chats/${chat.id}/variables/world`)).json()
  assert.deepEqual(snapshot.values.hero, { hp: 22, tags: ['x'] })
  await button('取消').click()
  await panel.getByLabel('变量范围').selectOption('message')
  await panel.getByText(/只附着/).waitFor()
  assert.equal(await panel.getByText('hero', { exact: true }).count(), 0)
})
