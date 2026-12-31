import assert from 'node:assert/strict'
import { test } from 'node:test'
import { answer } from './confirmation.mjs'
import { fixture } from './fixture.mjs'

test('File edits pause saved summaries across swipes until explicit review on each branch', async (t) => {
  const { page, base, post } = await fixture(t)
  await post('/app-settings', { model: 'compatible/test' }, 'PATCH')
  const actor = await post('/characters', { name: 'Guide' })
  const first = await post('/worlds/1/chats', {
    roster: { actors: [actor.id], muted: [] },
    options: {},
    history: [
      { is_user: true, mes: 'Read', nobot_files: [{ name: 'Notes.txt', text: 'File marker' }] },
      { is_user: false, name: 'Guide', mes: 'First', swipes: ['First', 'Other'], swipe_id: 0 },
    ]
      .map((line) => JSON.stringify(line))
      .join('\n'),
  })
  const path = `/worlds/1/chats/${first.id}`
  const get = (suffix) => post(path + suffix, undefined, 'GET')
  const [, other] = await get(`/messages/${first.leaf}/alternatives`)
  const summary = (cursor, text) => post(`${path}/summary`, { revision: cursor.revision, text }, 'PUT')
  const branch = (cursor, id) => post(`${path}/branches`, { revision: cursor.revision, id })
  const alternate = await branch(await summary(first, 'Summary A'), other.id)
  await branch(await summary(alternate, 'Summary B'), first.leaf)
  const prompt = async () => {
    const { cursor } = await get('')
    const view = await post(`${path}/prompt-preview`, {
      revision: cursor.revision,
      operation: { type: 'ask', text: 'Next' },
    })
    return JSON.stringify(view.messages)
  }
  const button = (name, target = page) => target.getByRole('button', { name, exact: true })
  const tracker = page.locator('.tracker')
  const dialog = page.getByRole('dialog', { name: '剧情摘要' })
  const review = '确认并重新使用原摘要'
  const open = async () => {
    await button('会话菜单').click()
    await button('剧情摘要').click()
    await dialog.getByText('待复核的摘要', { exact: true }).waitFor()
    await dialog.getByText(/已暂停发送给模型/).waitFor()
  }
  await page.setViewportSize({ width: 1440, height: 840 })
  await page.goto(base)
  await button('已采纳的摘要', tracker).click()
  await tracker.getByText('Summary A', { exact: true }).waitFor()
  assert.match(await prompt(), /Summary A/)
  await button('从上下文排除附件').click()
  await button('待复核的摘要', tracker).waitFor()
  await tracker.getByText(/已暂停发送给模型/).waitFor()
  await tracker.getByText('Summary A', { exact: true }).waitFor()
  assert.doesNotMatch(await prompt(), /Summary A|File marker/)
  await open()
  assert.equal(await dialog.getByLabel('摘要正文').inputValue(), 'Summary A')
  await button('关闭', dialog).click()
  assert.equal((await get('/summary')).needsReview, true)
  await open()
  await button(review, dialog).click()
  await dialog.waitFor({ state: 'detached' })
  await button('已采纳的摘要', tracker).waitFor()
  assert.match(await prompt(), /Summary A/)

  await button('下一版').click()
  await tracker.getByText('Summary B', { exact: true }).waitFor()
  assert.doesNotMatch(await prompt(), /Summary A|Summary B/)
  await open()
  await dialog.getByLabel('摘要正文').fill('Revised B')
  await button('保存摘要', dialog).click()
  await dialog.waitFor({ state: 'detached' })
  await tracker.getByText('Revised B', { exact: true }).waitFor()
  assert.match(await prompt(), /Revised B/)
  await button('上一版').click()
  await tracker.getByText('Summary A', { exact: true }).waitFor()
  assert.equal(await tracker.getByText(/已暂停发送给模型/).count(), 0)

  await button('恢复附件到上下文').click()
  await button('待复核的摘要', tracker).waitFor()
  await open()
  await button('清除摘要', dialog).click()
  await answer(page, '清除剧情摘要？', '清除')
  await tracker.getByText(/暂无摘要/).waitFor()
  assert.equal(await get('/summary'), null)
})
