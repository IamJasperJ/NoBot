import assert from 'node:assert/strict'
import { test } from 'node:test'
import { apiFetch, fixture } from './fixture.mjs'

async function open({ page, base }) {
  await page.setViewportSize({ width: 375, height: 740 })
  await page.goto(base)
  await page.getByRole('button', { name: '展开信息栏' }).click()
  await page.locator('nav').getByRole('button', { name: '世界书' }).click()
  const pane = page.getByRole('complementary', { name: '世界书', exact: true })
  const button = (name) => pane.getByRole('button', { name, exact: true })
  await button('世界书库').click()
  return { pane, button }
}

test('Related books stay inert until selected, retain separate role links and can be unlinked without deleting', async (t) => {
  const app = await fixture(t)
  const { post, page, base } = app
  const book = { name: 'Local atlas', entries: [{ keys: ['bridge'], content: 'Tower' }] }
  const refs = [
    { path: 'lorebooks/author/road', book: null, version: 'main' },
    { path: 'lorebooks/author/map', book },
    { path: 'lorebooks/author/history', version: 'old' },
  ]
  const actor = await post('/characters', {
    name: 'Walker',
    extensions: { world: 'Missing', chub: { related_lorebooks: refs } },
  })
  const second = await post('/characters', { name: 'Sailor' })
  const list = async () => (await apiFetch(`${base}/api/worlds/1/books`)).json()
  const events = []
  page.on('request', (r) => {
    if (r.url().endsWith('/related')) events.push(r.postDataJSON())
  })
  const { pane, button } = await open(app)
  await button('查看角色世界书').click()
  await pane.getByRole('combobox', { name: '选择角色卡' }).selectOption(actor.id)
  await button('下载并关联').waitFor()
  await pane.getByText('暂不支持此来源或版本。').waitFor()
  await pane.getByText(/未匹配到本地书/).waitFor()
  assert.deepEqual(events, [])
  assert.deepEqual(await list(), [])
  await button('导入并关联').click()
  await button('解除关联').waitFor()
  assert.equal(events.length, 1)
  assert.equal(events[0].enabled, true)
  const [first] = await list()
  assert.deepEqual(first.actors, [actor.id])
  assert.equal(first.linked, false)
  assert.equal(first.worldLinked, false)
  await button('解除关联').click()
  await button('关联此角色').waitFor()
  assert.deepEqual((await list())[0].actors, [])
  await button('关联此角色').click()
  await button('解除关联').waitFor()
  await button('打开世界书').click()
  const summary = (n) => pane.locator('summary').filter({ hasText: `关联角色 · ${n}` })
  await summary(1).click()
  const toggle = (name) => pane.getByRole('checkbox', { name, exact: true })
  assert.ok(await toggle('Walker').isChecked())
  await toggle('Sailor').click()
  await summary(2).waitFor()
  assert.deepEqual(new Set((await list())[0].actors), new Set([actor.id, second.id]))
  assert.ok(await button('删除世界书').isDisabled())
  await toggle('Walker').click()
  await summary(1).waitFor()
  await toggle('Sailor').click()
  await summary(0).waitFor()
  assert.deepEqual((await list())[0].actors, [])
  assert.ok(await button('删除世界书').isEnabled())
  assert.ok(await pane.evaluate((el) => el.scrollWidth <= el.clientWidth))
})

test('Standalone remote import sends only the submitted source and never enables a new book', async (t) => {
  const app = await fixture(t)
  const { page, post } = app
  await post('/characters', { name: 'Walker' })
  const calls = []
  await page.route('**/api/worlds/1/books/remote', async (route) => {
    calls.push(route.request().postDataJSON())
    const result = await post('/worlds/1/books', {
      name: 'Lighthouse',
      book: { entries: [{ keys: ['light'], content: 'Beacon' }] },
    })
    await route.fulfill({ json: result, status: 201 })
  })
  const { pane, button } = await open(app)
  await button('从链接导入世界书').click()
  const field = pane.getByLabel('Chub 世界书链接或 ID')
  await field.fill('  lorebooks/someone/story  ')
  assert.deepEqual(calls, [])
  await button('导入到书库').click()
  await pane.locator('.setting-entries').getByText('Beacon', { exact: false }).waitFor()
  assert.deepEqual(calls, [{ source: 'lorebooks/someone/story' }])
  assert.equal(await pane.getByRole('checkbox', { name: '本会话启用' }).isChecked(), false)
  await pane.locator('summary').filter({ hasText: '关联角色 · 0' }).waitFor()
})
