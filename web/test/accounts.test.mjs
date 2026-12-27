import assert from 'node:assert/strict'
import { test } from 'node:test'
import { answer } from './confirmation.mjs'
import { apiFetch, fixture } from './fixture.mjs'

const button = (page, name) => page.getByRole('button', { name, exact: true })
const nav = (page, name) => page.locator('nav').getByRole('button', { name, exact: true }).click()
async function credentials(page, name, code, action = '登录', pass = 'my test password') {
  if (code) {
    await button(page, '使用邀请码').click()
    await page.getByLabel('邀请码', { exact: true }).fill(code)
  }
  await page.getByLabel('用户名', { exact: true }).fill(name)
  await page.getByLabel('密码', { exact: true }).fill(pass)
  await button(page, action).click()
}
async function openAccount(page) {
  await nav(page, '用户设置')
  await button(page, '账号').click()
}
test('Administrator setup, invite redemption, account management and password changes work in the browser', async (t) => {
  const { page, browser, base } = await fixture(t, undefined, undefined, { anonymous: true })
  await page.setViewportSize({ width: 360, height: 680 })
  await page.goto(base)
  await page.getByRole('heading', { name: '创建管理员' }).waitFor()
  assert.equal(await page.locator('nav').count(), 0)
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await credentials(page, '店长', null, '创建管理员')
  await openAccount(page)
  await button(page, '创建成员').click()
  await page.getByLabel('用户名', { exact: true }).fill('private-user')
  await page.getByLabel('密码', { exact: true }).fill('password test one')
  await button(page, '确认创建').click()
  await page.getByText('private-user', { exact: true }).waitFor()
  await button(page, '生成邀请码').click()
  const code = await page.getByLabel('邀请码', { exact: true }).inputValue()
  assert.ok(code.length > 20)
  const member = await browser.newPage({ locale: 'zh-CN' })
  member.setDefaultTimeout(9000)
  await member.goto(base)
  await credentials(member, '访客', code, '使用邀请加入')
  await openAccount(member)
  assert.equal(await button(member, '创建成员').count(), 0)
  assert.equal(await button(member, '生成邀请码').count(), 0)
  await button(member, '修改密码').click()
  await member.getByLabel('当前密码').fill('my test password')
  await member.getByLabel('新密码').fill('new test password')
  await Promise.all([member.waitForEvent('load'), button(member, '保存密码').click()])
  await openAccount(member)
  await button(member, '退出登录').click()
  await credentials(member, '访客', null, '登录', 'new test password')
  await member.locator('nav').waitFor()
  await page.reload()
  await openAccount(page)
  const row = page.locator('.account-line').filter({ hasText: '访客' })
  await button(row, '停用账号').click()
  await answer(page, '停用账号 · 访客', '停用账号')
  await button(row, '启用账号').waitFor()
  await button(member, '登录').waitFor()
  await button(row, '启用账号').click()
  await button(row, '停用账号').waitFor()
  await credentials(member, '访客', null, '登录', 'new test password')
  await member.locator('nav').waitFor()
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
})

test('A published model can be used without exposing the admin endpoint or its credential', async (t) => {
  const requests = []
  const { page, browser, base, post, modelURL } = await fixture(t, async (req, res) => {
    if (req.method === 'GET') return res.end(JSON.stringify({ data: [{ id: 'chat/demo' }] }))
    let data = ''
    for await (const chunk of req) data += chunk
    requests.push([req.headers.authorization, JSON.parse(data).model])
    const chunk = {
      id: 'x',
      object: 'chat.completion.chunk',
      model: 'chat/demo',
      created: 1,
      choices: [{ index: 0, delta: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
    }
    res
      .writeHead(200, { 'content-type': 'text/event-stream' })
      .end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`)
  })
  await post('/admin/accounts', { username: 'member', password: 'my test password' })
  const endpoint = await post('/endpoints', { name: 'private upstream', apiKey: 'private-token', baseUrl: modelURL })
  await page.goto(base)
  await nav(page, '连接与模型')
  const panel = page.locator('#link')
  await panel.getByRole('combobox', { name: '连接', exact: true }).selectOption(endpoint.id)
  await button(panel, 'chat/demo').click()
  await panel.locator('summary').filter({ hasText: '共享模型' }).click()
  await panel.getByLabel('共享名称').fill('Public Demo')
  await button(panel, '发布模型 · chat/demo').click()
  await button(panel, '取消共享').waitFor()
  const member = await browser.newPage({ locale: 'zh-CN' })
  member.setDefaultTimeout(9000)
  await member.goto(base)
  await credentials(member, 'member')
  await nav(member, '连接与模型')
  const view = member.locator('#link')
  await view.getByRole('combobox', { name: '连接', exact: true }).selectOption('shared')
  await button(view, '设为默认模型').click()
  await view.getByText('默认模型 · Public Demo').waitFor()
  assert.equal(await button(view, '取消共享').count(), 0)
  const catalog = await (await member.request.get(`${base}/api/providers`)).json()
  assert.doesNotMatch(JSON.stringify(catalog), /private-token|private upstream|127\.0\.0\.1/)
  await button(view, '测试连接').click()
  await member.getByText('连接正常', { exact: true }).waitFor()
  assert.deepEqual(requests, [['Bearer private-token', 'chat/demo']])
  await button(panel, '取消共享').click()
  await answer(page, '取消共享 · Public Demo', '取消共享')
  await button(panel, '取消共享').waitFor({ state: 'detached' })

  await view.getByText('共享模型由管理员提供，使用时会将本次请求交给该模型服务。').waitFor()
  assert.ok(await button(view, '测试连接').isDisabled())
  assert.equal((await (await apiFetch(`${base}/api/admin/models`)).json()).length, 0)
})

test('Changing accounts clears all open tabs, drafts and per-account device selections', async (t) => {
  const { page, base, post, session } = await fixture(t)
  await post('/admin/accounts', { username: 'other', password: 'my test password' })
  const card = await post('/characters', { name: 'Private character', greeting: 'Secret greeting' })
  await post('/worlds/1/chats', { roster: { actors: [card.id], muted: [] }, options: {} })
  const second = await page.context().newPage()
  await Promise.all([page.goto(base), second.goto(base)])
  await second.getByLabel('消息草稿').fill('Never sent')
  await page.evaluate(
    (id) => localStorage.setItem(`nobot.appearance.${id}`, JSON.stringify({ size: 24 })),
    session.account.id,
  )
  await openAccount(page)
  await button(page, '退出登录').click()
  await button(second, '登录').waitFor()
  await credentials(page, 'other')
  await second.locator('nav').waitFor()
  assert.doesNotMatch(await second.locator('body').innerText(), /Private character|Secret greeting|Never sent/)
  assert.notEqual(
    await second.locator('.workspace').evaluate((el) => getComputedStyle(el).getPropertyValue('--reading-size')),
    '24px',
  )
})

test('The quick picker drops a revoked shared favorite in an already open member tab', async (t) => {
  const { base, post, modelURL, browser } = await fixture(t)
  await post('/admin/accounts', { username: 'member', password: 'my test password' })
  const endpoint = await post('/endpoints', { name: 'private upstream', apiKey: 'private-key', baseUrl: modelURL })
  const grant = await post('/admin/models', {
    name: 'Public Chat',
    endpoint: endpoint.id,
    revision: endpoint.revision,
    model: 'private-route',
  })
  const member = await browser.newPage({ locale: 'zh-CN' })
  member.setDefaultTimeout(10000)
  await member.goto(base)
  await credentials(member, 'member')
  await member.locator('nav').waitFor()
  const { session } = await (await member.request.get(`${base}/api/access`)).json()
  const send = async (path, data) => {
    const response = await member.request.post(`${base}/api${path}`, {
      headers: { 'x-nobot': '1', 'x-nobot-session': session.id },
      data,
    })
    assert.ok(response.ok(), String(response.status()))
    return response.json()
  }
  const actor = await send('/characters', { name: 'Friend', greeting: 'Hi' })
  await send('/worlds/1/chats', { roster: { actors: [actor.id], muted: [] }, options: { model: `shared/${grant.id}` } })
  await member.reload()
  const picker = button(member, '切换会话模型')
  await picker.filter({ hasText: 'Public Chat' }).click()
  await button(member, '收藏模型').click()
  await button(member, '取消收藏模型').waitFor()
  await post(`/admin/models/${grant.id}`, {}, 'DELETE')
  await picker.filter({ hasText: '连接不可用' }).waitFor()
  await button(member, '取消收藏模型').waitFor({ state: 'detached' })
  assert.doesNotMatch(
    await member.locator('.model-picker').innerText(),
    /private-key|private upstream|private-route|Public Chat/,
  )
})
