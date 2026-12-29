import assert from 'node:assert/strict'
import { test } from 'node:test'
import { apiFetch, fixture } from './fixture.mjs'

test('Selecting a long greeting changes only the active branch and keeps the draft', async (t) => {
  const { page, base, post } = await fixture(t)
  const actor = await post('/characters', {
    name: 'Reader',
    greeting: 'First line',
    alternateGreetings: Array.from({ length: 47 }, (_, i) => `Path ${i + 1} for {{char}}\n${'word '.repeat(300)}`),
  })
  const chat = await post('/worlds/1/chats', { roster: { actors: [actor.id], muted: [] }, options: {} })
  await post(`/worlds/1/chats/${chat.id}/messages`, {
    revision: chat.revision,
    line: { kind: 'player', text: 'Old story' },
  })
  const requests = []
  page.on('request', (req) => {
    if (/\/(greetings|runs)(\?|$)/.test(req.url())) requests.push([req.method(), new URL(req.url()).pathname])
  })
  await page.setViewportSize({ width: 360, height: 720 })
  await page.goto(base)
  const button = (name) => page.getByRole('button', { name, exact: true })
  const draft = page.getByLabel('消息草稿')
  await draft.fill('Unsent')
  await button('会话菜单').click()
  assert.deepEqual(requests, [])
  await button('切换开场白').click()
  const picker = page.getByRole('combobox', { name: '选择开场白' })
  await picker.selectOption('46')
  await button('下一条开场白').click()
  assert.equal(await picker.inputValue(), '47')
  assert.ok(await button('下一条开场白').isDisabled())
  assert.equal(await page.locator('.greeting-preview').count(), 1)
  assert.match(await page.locator('.greeting-preview').innerText(), /^Path 47 for Reader/)
  await page.getByText(/原剧情会保留/).waitFor()
  await button('使用这条开场白').click()
  const lines = page.locator('article[data-id]')
  await lines.filter({ hasText: 'Path 47 for Reader' }).waitFor()
  assert.equal(await lines.count(), 1)
  assert.equal(await draft.inputValue(), 'Unsent')
  await button('回到刚才的剧情').click()
  await lines.filter({ hasText: 'Old story' }).waitFor()
  assert.equal(await lines.count(), 2)
  assert.deepEqual(
    requests,
    ['GET', 'POST'].map((method) => [method, `/api/worlds/1/chats/${chat.id}/greetings`]),
  )
})

test('Group greetings use the selected speaker and non-branching worlds omit the switch', async (t) => {
  const { page, base, post } = await fixture(t)
  const first = await post('/characters', { name: 'First' })
  const second = await post('/characters', {
    name: 'Second',
    greeting: '{{noop}}',
    v3: { group_only_greetings: ['Team'] },
  })
  const actors = [first.id, second.id]
  await post('/worlds/1/chats', { roster: { actors, muted: [] }, options: {}, greeting: null })
  const button = (name) => page.getByRole('button', { name, exact: true })
  await page.goto(base)
  await button('会话菜单').click()
  await button('切换开场白').click()
  await page.getByText('该角色没有可用的开场白。').waitFor()
  await page.getByLabel('开场角色').selectOption({ label: 'Second' })
  const picker = page.getByLabel('选择开场白')
  await picker.waitFor()
  assert.equal(await picker.inputValue(), '1')
  assert.equal(await page.locator('.greeting-preview').innerText(), 'Team')
  await button('使用这条开场白').click()
  await page.locator('article[data-id]').filter({ hasText: 'Team' }).waitFor()
  const { chat } = await (await apiFetch(`${base}/api/resume`)).json()
  assert.equal(chat.messages[0].speakerName, 'Second')
  const world = await post('/worlds', { name: 'Story', description: '', worldTime: null, actors })
  await post(`/worlds/${world.id}/chats`, { roster: { actors, muted: [] }, options: {} })
  await page.reload()
  await button('会话菜单').click()
  await button('搜索与收藏').waitFor()
  assert.equal(await button('切换开场白').count(), 0)
})

test('Inline greeting arrows follow the card order, skip empty macros and keep an unsent draft', async (t) => {
  const { page, base, post } = await fixture(t)
  const actor = await post('/characters', {
    name: 'Ada',
    greeting: 'First greeting',
    alternateGreetings: ['{{noop}}', 'Middle greeting for {{char}}', 'Last greeting'],
  })
  const chat = await post('/worlds/1/chats', {
    roster: { actors: [actor.id], muted: [] },
    options: {},
    greeting: 2,
  })
  const writes = []
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname
    if (request.method() !== 'GET' && path.startsWith(`/api/worlds/1/chats/${chat.id}/`)) writes.push(path)
  })
  await page.goto(base)
  const opening = page.locator('#chat article[data-id]')
  const previous = opening.getByRole('button', { name: '上一条开场白', exact: true })
  const next = opening.getByRole('button', { name: '下一条开场白', exact: true })
  const draft = page.getByLabel('消息草稿')
  async function expectGreeting(text, number) {
    await opening.getByText(text, { exact: true }).waitFor()
    await opening.getByText(`${number} / 3`, { exact: true }).waitFor()
    assert.equal(await opening.count(), 1)
  }
  await expectGreeting('Middle greeting for Ada', 2)
  await draft.press('ArrowLeft')
  await expectGreeting('First greeting', 1)
  assert.ok(await previous.isDisabled())
  await draft.press('ArrowRight')
  await expectGreeting('Middle greeting for Ada', 2)
  await draft.fill('Unsent')
  await draft.press('ArrowRight')
  await next.click()
  await expectGreeting('Last greeting', 3)
  assert.ok(await next.isDisabled())
  assert.equal(await draft.inputValue(), 'Unsent')
  await previous.click()
  await expectGreeting('Middle greeting for Ada', 2)
  assert.equal(await draft.inputValue(), 'Unsent')
  assert.equal(writes.length, 4)
  for (const path of writes) assert.match(path, /\/messages\/\d+\/opening$/)
  const { chat: selected } = await (await apiFetch(`${base}/api/resume`)).json()
  assert.equal(selected.cursor.leaf, chat.leaf)
})

test('A linear world allows choosing an opening in place only until the conversation starts', async (t) => {
  const { page, base, post } = await fixture(t)
  const actor = await post('/characters', { name: 'Ada', greeting: 'First greeting', alternateGreetings: ['Second'] })
  const actors = [actor.id]
  const world = await post('/worlds', { name: 'Story', description: '', worldTime: null, actors })
  const root = `/worlds/${world.id}/chats`
  const chat = await post(root, { roster: { actors, muted: [] }, options: {} })
  await page.goto(base)
  const lines = page.locator('#chat article[data-id]')
  const previous = lines.getByRole('button', { name: '上一条开场白', exact: true })
  const next = lines.getByRole('button', { name: '下一条开场白', exact: true })
  await lines.getByText('1 / 2', { exact: true }).waitFor()
  await next.click()
  await lines.getByText('Second', { exact: true }).waitFor()
  await lines.getByText('2 / 2', { exact: true }).waitFor()
  assert.ok(await previous.isEnabled())
  const { chat: selected } = await (await apiFetch(`${base}/api/resume`)).json()
  assert.equal(selected.cursor.leaf, chat.leaf)
  assert.equal(selected.messages.length, 1)
  await post(`${root}/${chat.id}/messages`, {
    revision: selected.cursor.revision,
    line: { kind: 'player', text: 'Start the story' },
  })
  await page.reload()
  await lines.getByText('Start the story', { exact: true }).waitFor()
  await lines.getByText('Second', { exact: true }).waitFor()
  assert.equal(await lines.count(), 2)
  assert.equal(await previous.count(), 0)
  assert.equal(await next.count(), 0)
})
