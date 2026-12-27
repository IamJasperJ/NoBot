import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { answer } from './confirmation.mjs'
import { apiFetch, fixture } from './fixture.mjs'

const button = (scope, name) => scope.getByRole('button', { name, exact: true })
async function session(t) {
  const { page, base, post } = await fixture(t)
  const a = await post('/characters', { name: 'North', greeting: 'Initial line' })
  const b = await post('/characters', { name: 'West' })
  const world = await post('/worlds', {
    name: 'Valley',
    description: 'In the hills',
    worldTime: null,
    actors: [a.id, b.id],
  })
  const chat = await post(`/worlds/${world.id}/chats`, {
    roster: { actors: [a.id, b.id], muted: [] },
    options: { title: 'Evening' },
  })
  const get = async (path) => (await apiFetch(`${base}/api${path}`)).json()
  const nav = (name) => button(page.locator('nav'), name).click()
  await page.goto(base)
  await page.locator('.draft').waitFor()
  return { page, a, b, world, chat, post, get, nav }
}

test('A world-only character override can be reset, and exporting always uses the original card', async (t) => {
  const { page, a, world, get, nav } = await session(t)
  const card = page.locator('#cast')
  const path = `/worlds/${world.id}/cast/${a.id}`
  await nav('角色管理')
  await button(card, '编辑资料 · North').click()
  await button(card, '导出角色卡').click()
  const download = page.waitForEvent('download')
  await card.getByRole('link', { name: 'JSON', exact: true }).click()
  const source = JSON.parse(await readFile(await (await download).path(), 'utf8'))
  assert.equal(source.data.name, 'North')
  await card.getByLabel('编辑范围').selectOption('world')
  await card.getByLabel('姓名', { exact: true }).fill('Polar')
  await button(card, '保存修改').click()
  await button(card, '编辑资料 · Polar').waitFor()
  assert.equal((await get(path)).data.name, 'Polar')
  assert.equal((await get(`/characters/${a.id}`)).name, 'North')
  await button(card, '编辑资料 · Polar').click()
  await card.getByLabel('编辑范围').selectOption('world')
  await button(card, '恢复继承').click()
  await answer(page, '恢复继承 · Polar', '恢复继承')
  await button(card, '编辑资料 · North').waitFor()
  assert.deepEqual((await get(path)).overrides, {})
})

test('Detached chats can be saved as a group again, and new group profiles do not mutate the active chat', async (t) => {
  const { page, a, b, chat, world, get, nav } = await session(t)
  const panel = page.locator('#chats')
  const click = (name) => button(panel, name).click()
  await nav('管理会话')
  await panel.getByRole('button', { name: /当前群组/ }).click()
  await click('删除群组')
  await answer(page, '删除群组', '删除群组')
  await click('保存为群组')
  await panel.getByRole('button', { name: /当前群组/ }).waitFor()
  await click('新建群组')
  await panel.getByLabel('群组名称').fill('Cohort')
  const add = panel.getByRole('combobox', { name: '添加成员' })
  await add.selectOption(a.id)
  await add.selectOption(b.id)
  await click('保存群组')
  await panel.getByText('Cohort', { exact: true }).waitFor()
  const current = (await get('/resume')).chat
  assert.equal(current.cursor.id, chat.id)
  assert.notEqual(current.group.name, 'Cohort')
  assert.equal((await get(`/worlds/${world.id}/groups`)).length, 2)
})

test('Exporting JSONL through the history panel downloads the active session', async (t) => {
  const { page, nav } = await session(t)
  await nav('管理会话')
  const panel = page.locator('#chats')
  await panel.getByText('会话设置', { exact: true }).click()
  const download = page.waitForEvent('download')
  await panel.getByRole('link', { name: '导出会话' }).click()
  const file = await download
  assert.match(file.suggestedFilename(), /Evening\.jsonl$/)
  const lines = (await readFile(await file.path(), 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
  assert.equal(lines[0].chat_metadata.title, 'Evening')
  assert.ok(lines.some((line) => line.mes === 'Initial line'))
})

test('The account owner can revoke an invite and update a local compatible key without exposing it', async (t) => {
  const { page, base, post, modelURL } = await fixture(t, (req, res) => {
    req.resume()
    res.end(JSON.stringify({ data: [{ id: 'demo' }] }))
  })
  await post('/app-settings', { model: 'compatible/demo' }, 'PATCH')
  await page.goto(base)
  const nav = (name) => button(page.locator('nav'), name).click()
  await nav('用户设置')
  await button(page, '账号').click()
  await button(page, '生成邀请码').click()
  await button(page, '撤销邀请').click()
  await button(page, '撤销邀请').waitFor({ state: 'detached' })
  assert.equal((await (await apiFetch(`${base}/api/admin/accounts`)).json()).invitations.length, 0)
  await nav('连接与模型')
  const panel = page.locator('#link')
  await button(panel, '设置密钥').click()
  await panel.getByLabel('服务地址', { exact: true }).fill(modelURL)
  await panel.getByLabel('API 密钥', { exact: true }).fill('local-new-test')
  await button(panel, '保存并拉取模型').click()
  await button(panel, 'demo').waitFor()
  assert.doesNotMatch(await panel.innerText(), /local-new-test/)
})
