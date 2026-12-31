import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { strToU8, zipSync } from 'fflate'
import { ImageStore } from '../../src/characters/cards.ts'
import { parseCharacter } from '../../src/characters/character.ts'
import { answer } from './confirmation.mjs'
import { apiFetch, fixture } from './fixture.mjs'

function backup() {
  const db = new DatabaseSync(':memory:')
  const png = new ImageStore(db).exportPng(parseCharacter({ name: 'Guide', greeting: 'Welcome' }))
  db.close()
  const chat = [
    { user_name: 'Reader', character_name: 'Guide', chat_metadata: {} },
    { name: 'Reader', is_user: true, mes: 'Which way?' },
    { name: 'Guide', is_user: false, mes: 'North', swipes: ['East', 'North'], swipe_id: 1 },
  ]
  return {
    name: 'backup.zip',
    mimeType: 'application/zip',
    buffer: Buffer.from(
      zipSync({
        'characters/Guide.png': png,
        'chats/Guide/Adventure.jsonl': strToU8(chat.map((line) => JSON.stringify(line)).join('\n')),
        'secrets.json': strToU8('{"apiKey":"sensitive-test-value"}'),
      }),
    ),
  }
}

test('SillyTavern backup preview is disposable, selective and safe to repeat', { timeout: 60000 }, async (t) => {
  const { page, base, post } = await fixture(t)
  const original = await post('/worlds/1/chats', { options: { title: 'Original' }, roster: { actors: [], muted: [] } })
  const get = async (path) => (await apiFetch(`${base}/api${path}`)).json()
  const source = backup()
  await page.goto(base)
  const panel = page.locator('.tavern-import')
  const click = (name) => panel.getByRole('button', { name, exact: true }).click()
  const scan = async () => {
    await panel.getByLabel('备份 ZIP').setInputFiles(source)
    await click('扫描备份')
    await panel.getByRole('checkbox', { name: '角色卡', exact: true }).waitFor()
    assert.doesNotMatch(await panel.textContent(), /sensitive-test-value/)
  }
  await page.locator('nav').getByRole('button', { name: '用户设置' }).click()
  await page.getByText('从 SillyTavern 迁移', { exact: true }).click()
  await scan()
  assert.equal((await get('/characters')).length, 0)
  const discarded = page.waitForResponse(
    (r) => r.request().method() === 'DELETE' && r.url().includes('/imports/tavern/'),
  )
  await click('取消迁移')
  assert.equal((await discarded).status(), 204)
  const next = page.waitForResponse(`${base}/api/imports/tavern/preview`)
  await scan()
  const { ticket } = await (await next).json()
  const expiry = await apiFetch(`${base}/api/imports/tavern/${ticket}`, {
    method: 'DELETE',
    headers: { 'X-NoBot': '1' },
  })
  assert.equal(expiry.status, 204)
  const rejected = page.waitForResponse(`${base}/api/imports/tavern/commit`)
  await click('迁移所选内容')
  await answer(page, '确认迁移到默认世界？', '确认迁移')
  assert.equal((await rejected).status(), 410)
  await panel.getByLabel('备份 ZIP').waitFor()
  await scan()
  await panel.getByRole('checkbox', { name: '聊天记录', exact: true }).uncheck()
  assert.equal(await panel.getByLabel('包含聊天引用的图片与附件').count(), 0)
  await click('迁移所选内容')
  await answer(page, '确认迁移到默认世界？', '取消')
  assert.equal((await get('/characters')).length, 0)
  await panel.getByRole('checkbox', { name: '聊天记录', exact: true }).check()
  await panel.getByLabel('包含聊天引用的图片与附件').uncheck()
  const committing = page.waitForRequest(`${base}/api/imports/tavern/commit`)
  await click('迁移所选内容')
  await answer(page, '确认迁移到默认世界？', '确认迁移')
  assert.deepEqual((await committing).postDataJSON().kinds.sort(), ['characters', 'chats'])
  await panel.getByRole('button', { name: '选择其他备份' }).waitFor()
  assert.equal((await get('/resume')).chat.cursor.id, original.id)
  assert.equal((await get('/characters')).length, 1)
  await panel.locator('.migration-category').filter({ hasText: '聊天记录' }).locator('summary').click()
  await click('打开会话')
  await page.locator('article .prose').filter({ hasText: 'North' }).waitFor()
  assert.equal((await get('/resume')).chat.members[0].data.name, 'Guide')
  await page.locator('nav').getByRole('button', { name: '用户设置' }).click()
  await page.getByText('从 SillyTavern 迁移', { exact: true }).click()
  await scan()
  assert.ok(await panel.getByRole('button', { name: '迁移所选内容' }).isDisabled())
  await page.setViewportSize({ width: 375, height: 720 })
  await panel.locator('.migration-category').filter({ hasText: '角色卡' }).locator('summary').click()
  await panel.getByText('已存在', { exact: true }).waitFor()
  assert.ok(await panel.evaluate((node) => node.scrollWidth <= node.clientWidth))
  await click('取消迁移')
})

test('Larger backups upload in bounded slices and stream both preview and commit', { timeout: 70000 }, async (t) => {
  const { page, base, post } = await fixture(t)
  await post('/characters', { name: 'Guide', description: 'Existing character' })
  const upload = backup()
  upload.buffer = Buffer.from(
    zipSync(
      {
        'characters/Guide.json': strToU8(JSON.stringify({ name: 'Guide', description: 'A new character' })),
        'user/images/unused.jpg': new Uint8Array(5 * 1024 * 1024),
      },
      { level: 0 },
    ),
  )
  const chunks = []
  page.on('request', (req) => {
    if (req.method() === 'PUT' && req.url().includes('/imports/tavern/uploads/'))
      chunks.push(Number(new URL(req.url()).searchParams.get('offset')))
  })
  await page.goto(base)
  await page.locator('nav').getByRole('button', { name: '用户设置' }).click()
  await page.getByText('从 SillyTavern 迁移', { exact: true }).click()
  const panel = page.locator('.tavern-import')
  await panel.getByLabel('备份 ZIP').setInputFiles(upload)
  await panel.getByLabel('同名资料另存为副本', { exact: true }).check()
  await panel.getByRole('button', { name: '扫描备份' }).click()
  const submit = panel.getByRole('button', { name: '迁移所选内容' })
  await submit.waitFor()
  assert.ok(await submit.isEnabled())
  assert.deepEqual(chunks, [0, 4 * 1024 * 1024])
  await submit.click()
  await answer(page, '确认迁移到默认世界？', '确认迁移')
  await panel.getByRole('button', { name: '选择其他备份' }).waitFor()
  const names = (await (await apiFetch(`${base}/api/characters`)).json()).map((item) => item.name)
  assert.equal(new Set(names).size, 2)
  assert.ok(names.includes('Guide'))
})
