import assert from 'node:assert/strict'
import { test } from 'node:test'
import { apiFetch, fixture } from './fixture.mjs'

async function setup(t, story) {
  const { page, base, post } = await fixture(t)
  const actor = await post('/characters', { name: 'Harper' })
  const create = (title, lines) =>
    post('/worlds/1/chats', {
      roster: { actors: [actor.id], muted: [] },
      options: { title },
      history: lines.map((m) => JSON.stringify({ is_user: false, name: actor.name, ...m })).join('\n'),
    })
  const other = await create('A', [{ mes: 'Other chat' }])
  const chat = await create('B', story)
  const path = `/worlds/1/chats/${chat.id}`
  const get = async (url) => (await apiFetch(`${base}/api${url}`)).json()
  const button = (name, root = page) => root.getByRole('button', { name, exact: true })
  const rows = page.locator('article[data-id]')
  const line = (text) => rows.filter({ has: page.getByText(text, { exact: true }) })
  const menu = async (name) => {
    await button('会话菜单').click()
    await button(name).click()
  }
  async function confirm(control, accept = true) {
    await control.click()
    const dialog = page.getByRole('dialog')
    const cancel = button('取消', dialog)
    await cancel.waitFor()
    assert.ok(await cancel.evaluate((el) => el === document.activeElement))
    const text = await dialog.innerText()
    assert.match(text, /历史会话 → 会话版本/)
    if (accept) await button('确认删除', dialog).click()
    else await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'detached' })
    return text
  }
  await page.setViewportSize({ width: 360, height: 730 })
  await page.goto(base)
  await rows.first().waitFor()
  return { page, button, line, rows, menu, confirm, get, path, post, chat, other }
}

test('Removing a chat from history respects cancellation, current selection and other drafts', async (t) => {
  const { page, button, menu, confirm, get, path, chat } = await setup(t, [{ mes: 'Current chat' }])
  const draft = page.locator('.draft')
  await draft.fill('Keep writing')
  await menu('历史会话')
  const remove = button('删除会话 · A')
  assert.match(await confirm(remove, false), /将删除的消息数 · 1/)
  assert.ok(await remove.evaluate((el) => el === document.activeElement))
  assert.equal((await get('/worlds/1/chats')).length, 2)
  await confirm(remove)
  await remove.waitFor({ state: 'detached' })
  assert.equal((await get('/resume')).chat.cursor.id, chat.id)
  assert.equal((await get('/worlds/1/chats')).length, 1)
  await button('关闭面板').click()
  assert.equal(await draft.inputValue(), 'Keep writing')
  assert.equal((await get(path)).messages[0].content, 'Current chat')
  await menu('历史会话')
  await confirm(button('删除会话 · B'))
  await page.getByText('无最近聊天', { exact: true }).waitFor({ state: 'attached' })
  assert.equal((await get('/resume')).chat, null)
  assert.deepEqual(await get('/worlds/1/chats'), [])
})

test('Single and bulk deletion preserve later messages and discard only selected rows on loaded pages', async (t) => {
  const { page, button, line, rows, menu, confirm, get, path } = await setup(
    t,
    Array.from({ length: 68 }, (_, i) => ({ mes: `Line ${i}` })),
  )
  const draft = page.locator('.draft')
  await draft.fill('Not sent')
  await button('加载更早的消息').click()
  await button('消息操作', line('Line 1')).click()
  assert.match(await confirm(button('删除此消息')), /将删除的消息数 · 1/)
  await line('Line 1').waitFor({ state: 'detached' })
  await line('Line 2').waitFor()
  await menu('批量选择消息')
  await line('Line 2').getByRole('checkbox').check()
  await page.keyboard.press('Escape')
  assert.equal(await draft.inputValue(), 'Not sent')
  await menu('批量选择消息')
  assert.ok(await button('删除所选').isDisabled())
  for (const i of [0, 2, 67]) await line(`Line ${i}`).getByRole('checkbox').check()
  assert.match(await confirm(button('删除所选')), /将删除的消息数 · 3/)
  await line('Line 67').waitFor({ state: 'detached' })
  await draft.waitFor()
  assert.equal(await draft.inputValue(), 'Not sent')
  assert.equal(await rows.count(), 64)
  assert.equal(await rows.first().locator('.prose').innerText(), 'Line 3')
  assert.equal(await rows.last().locator('.prose').innerText(), 'Line 66')
  assert.equal(await button('加载更早的消息').count(), 0)
  assert.equal((await get(path)).messages.at(-1).content, 'Line 66')
})

test('Deleting a subtree reports off-path replies and keeps sibling alternatives selectable', async (t) => {
  const { button, line, menu, confirm, get, path, page } = await setup(t, [
    { mes: 'Introduction' },
    { mes: 'Which way?', is_user: true, name: 'Player' },
    { mes: 'West', swipes: ['West', 'East'], swipe_id: 0 },
    { mes: 'When?', is_user: true, name: 'Player' },
    { mes: 'Night', swipes: ['Night', 'Day'], swipe_id: 0 },
  ])
  await button('消息操作', line('West')).click()
  const warning = await confirm(button('从此处删除后续剧情'))
  assert.match(warning, /将删除的消息数 · 4/)
  assert.match(warning, /其中其他分支的消息 · 1/)
  await line('West').waitFor({ state: 'detached' })
  assert.deepEqual(
    (await get(path)).messages.map((m) => m.content),
    ['Introduction', 'Which way?'],
  )
  await menu('剧情分支')
  await page.getByRole('dialog').getByRole('button', { name: /East/ }).click()
  await line('East').waitFor()
  assert.deepEqual(
    (await get(path)).messages.map((m) => m.content),
    ['Introduction', 'Which way?', 'East'],
  )
})

test('A revision change after preview rejects removal and reopens the current timeline', async (t) => {
  const { button, line, confirm, get, path, page, post } = await setup(t, [{ mes: 'Before' }])
  await page.route(`**${path}/removal`, async (route) => {
    if (route.request().method() === 'DELETE') {
      const { cursor } = await get(path)
      await post(`${path}/messages`, { revision: cursor.revision, line: { kind: 'player', text: 'Concurrent' } })
    }
    await route.fallback()
  })
  await button('消息操作', line('Before')).click()
  await confirm(button('删除此消息'))
  await line('Concurrent').waitFor()
  assert.deepEqual(
    (await get(path)).messages.map((m) => m.content),
    ['Before', 'Concurrent'],
  )
})
