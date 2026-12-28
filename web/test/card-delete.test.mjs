import assert from 'node:assert/strict'
import { test } from 'node:test'
import { apiFetch, fixture } from './fixture.mjs'

async function setup(t) {
  const { page, base, post } = await fixture(t)
  const get = async (path) => (await apiFetch(`${base}/api${path}`)).json()
  const add = (name) => post('/characters', { name })
  const chat = (actors, player) =>
    post('/worlds/1/chats', {
      options: {},
      roster: { actors: actors.map((a) => a.id), muted: [], player: player?.id },
      history: actors.map((a) => JSON.stringify({ name: a.name, mes: `${a.name}的消息`, is_user: false })).join('\n'),
    })
  const button = (name, root = page) => root.getByRole('button', { name, exact: true })
  const open = async (name = '角色管理') => {
    await page.goto(base)
    if (page.viewportSize().width < 760) await button('展开导航栏').click()
    await button(name, page.locator('nav')).click()
  }
  const dialog = page.getByRole('dialog', { name: '删除角色卡' })
  const submit = button('永久删除', dialog)
  const direct = dialog.getByRole('checkbox', { name: /同时删除关联单聊/ })
  async function remove(name) {
    await button(`删除角色卡 · ${name}`).click()
    await dialog.getByText('此操作无法撤销。').waitFor()
  }
  async function confirm() {
    await submit.click()
    await page.getByRole('status').filter({ hasText: '角色卡已删除' }).waitFor()
  }
  return { page, post, get, add, chat, button, open, dialog, submit, direct, remove, confirm }
}

test('A card without chats can be deleted from the editor, while cancellation and multi-select protect the list', async (t) => {
  const { page, get, add, button, open, dialog, direct, remove, confirm } = await setup(t)
  const first = await add('晴')
  const second = await add('雨')
  await page.setViewportSize({ width: 360, height: 640 })
  await open()
  await button('发起群聊').click()
  await button('选择成员 · 晴').click()
  assert.equal(await button('删除角色卡 · 晴').count(), 0)
  await button('取消多选').click()
  await remove('晴')
  assert.equal(await direct.count(), 0)
  assert.ok(await button('取消', dialog).evaluate((el) => el === document.activeElement))
  await page.keyboard.press('Escape')
  await dialog.waitFor({ state: 'detached' })
  assert.equal((await get(`/characters/${first.id}`)).name, '晴')
  await button('编辑资料 · 晴').click()
  await button('删除角色卡').click()
  await dialog.getByText(/关联会话.*0/).waitFor()
  await confirm()
  await button('新对话 · 雨').waitFor()
  assert.equal(await button('新对话 · 晴').count(), 0)
  assert.deepEqual(
    (await get('/characters')).map((c) => c.id),
    [second.id],
  )
})

test('Deleting the default persona removes its card across worlds but keeps direct chats, names and drafts by default', async (t) => {
  const { page, get, post, add, chat, open, dialog, direct, remove, confirm, button } = await setup(t)
  const actor = await add('秋')
  const current = await chat([actor])
  const world = await post('/worlds', { name: '远方', description: '', worldTime: null, actors: [actor.id] })
  await post('/worlds/1/select', { chat: current.id })
  await post('/app-settings', { defaultPersona: actor.id }, 'PATCH')
  await page.setViewportSize({ width: 360, height: 640 })
  await open('我的人设')
  await remove('秋')
  assert.equal(await direct.isChecked(), false)
  await dialog.getByText(/关联自建世界.*1.*关联会话.*1/).waitFor()
  assert.ok(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth))
  await direct.check()
  await dialog.getByRole('button', { name: '取消' }).click()
  await remove('秋')
  assert.equal(await direct.isChecked(), false)
  await page.locator('dialog').getByRole('button', { name: '取消' }).click()
  await page.getByRole('button', { name: '关闭面板' }).click()
  await page.locator('.draft').fill('未发送')
  await button('展开导航栏').click()
  await page.locator('nav').getByRole('button', { name: '我的人设' }).click()
  await remove('秋')
  await confirm()
  const { chat: kept } = await get('/resume')
  assert.equal(kept.cursor.id, current.id)
  assert.equal(kept.members.length, 0)
  assert.equal(kept.messages[0].content, '秋的消息')
  assert.equal(kept.messages[0].speakerName, '秋')
  assert.equal((await get('/app-settings')).defaultPersona, null)
  assert.equal((await get(`/worlds/${world.id}`)).cast.length, 0)
  assert.equal(await page.locator('.draft').inputValue(), '未发送')
})

test('Explicit direct deletion returns to welcome and preserves group and player-only appearances', async (t) => {
  const { page, get, add, chat, open, direct, remove, confirm } = await setup(t)
  const actor = await add('星')
  const peer = await add('月')
  const group = await chat([actor, peer])
  const user = await chat([peer], actor)
  await chat([actor])
  await open()
  await remove('星')
  await direct.check()
  await confirm()
  await page.locator('.welcome').waitFor({ state: 'attached' })
  assert.equal((await get('/resume')).chat, null)
  assert.deepEqual((await get('/worlds/1/chats')).map((c) => c.id).sort(), [group.id, user.id].sort())
  const saved = await get(`/worlds/1/chats/${group.id}`)
  assert.deepEqual(
    saved.members.map((m) => m.characterId),
    [peer.id],
  )
  assert.equal(saved.messages[0].speakerName, '星')
})

test('A stale card draft cannot delete a different version of the original', async (t) => {
  const { page, post, add, button, open, dialog, submit } = await setup(t)
  const actor = await add('晨')
  await open()
  await button('编辑资料 · 晨').click()
  const name = page.getByRole('textbox', { name: '姓名', exact: true })
  await name.fill('本地编辑')
  await post(`/characters/${actor.id}`, { updatedAt: actor.updatedAt, patch: { name: '暮' } }, 'PATCH')
  await button('删除角色卡').click()
  await dialog
    .getByRole('alert')
    .filter({ hasText: /原卡已在别处修改/ })
    .waitFor()
  assert.ok(await submit.isDisabled())
  await button('取消', dialog).click()
  assert.equal(await name.inputValue(), '本地编辑')
})

test('A changed set of linked chats requires a new confirmation without reusing the previous opt-in', async (t) => {
  const { page, get, add, chat, open, dialog, direct, remove, submit } = await setup(t)
  const actor = await add('树')
  await chat([actor])
  await open()
  await remove('树')
  await direct.check()
  await chat([actor])
  await submit.click()
  await page.getByText('角色卡或关联会话已更新，请重新确认删除范围。').waitFor()
  assert.equal((await get('/worlds/1/chats')).length, 2)
  await remove('树')
  await dialog.getByText(/关联会话.*2/).waitFor()
  assert.equal(await direct.isChecked(), false)
})
