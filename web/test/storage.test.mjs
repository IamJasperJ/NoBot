import assert from 'node:assert/strict'
import { test } from 'node:test'
import { answer } from './confirmation.mjs'
import { fixture } from './fixture.mjs'

test('Storage only scans on demand. An outdated preview requires confirmation of the new counts', async (t) => {
  const { page, base } = await fixture(t)
  let scans = 0
  const submitted = []
  const empty = { count: 0, bytes: 0 }
  await page.route('**/api/storage', (route) => {
    if (route.request().method() === 'DELETE') {
      submitted.push(route.request().postDataJSON())
      return submitted.length === 1
        ? route.fulfill({ status: 409, json: { error: 'Preview expired' } })
        : route.fulfill({ json: { images: { count: 1, bytes: 1024 }, clips: empty } })
    }
    const count = Math.max(0, 2 - submitted.length)
    return route.fulfill({
      json: {
        ticket: `preview-${++scans}`,
        graceDays: 7,
        images: { count: 4, bytes: 4096 },
        clips: empty,
        messages: empty,
        files: empty,
        versions: empty,
        chats: [],
        snapshots: [],
        protectedRecent: { count: 1, bytes: 256 },
        protectedUnknown: { count: 1, bytes: 512 },
        reclaimable: { images: { count, bytes: count * 1024 }, clips: empty },
      },
    })
  })
  await page.goto(base)
  await page.locator('nav').getByRole('button', { name: '用户设置' }).click()
  await page.getByPlaceholder('搜索设置').fill('清理')
  const open = page.getByText('存储管理', { exact: true })
  await open.waitFor()
  assert.equal(scans, 0)
  await open.click()
  await page.getByText('近 7 天受保护的媒体').waitFor()
  const clean = page.getByRole('button', { name: /清理未引用的媒体/ })
  const question = '永久清理未引用的媒体？'
  await clean.click()
  assert.match(await answer(page, question, '取消'), /2 KiB/)
  assert.equal(scans, 1)
  assert.deepEqual(submitted, [])
  await clean.click()
  await answer(page, question, '永久清理')
  await page.getByRole('button', { name: /清理未引用的媒体 · 1 · 1 KiB/ }).waitFor()
  assert.deepEqual(submitted, [{ ticket: 'preview-1' }])
  await clean.click()
  assert.match(await answer(page, question, '永久清理'), /1 KiB/)
  await page.getByText('当前没有可清理的媒体。').waitFor()
  assert.deepEqual(submitted, [{ ticket: 'preview-1' }, { ticket: 'preview-2' }])
  assert.equal(scans, 3)
  assert.equal(await clean.count(), 0)
})

test('The account storage preview protects a custom wallpaper', async (t) => {
  const { page, base } = await fixture(t)
  await page.goto(base)
  const nav = (name) => page.locator('nav').getByRole('button', { name, exact: true }).click()
  await nav('聊天背景')
  const upload = page.waitForResponse('**/api/images?purpose=wallpaper')
  await page.getByLabel('上传背景到资料库').setInputFiles({
    name: 'sky.gif',
    mimeType: 'image/gif',
    buffer: Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64'),
  })
  assert.ok((await upload).ok())
  await nav('用户设置')
  const scan = page.waitForResponse('**/api/storage')
  await page.getByText('存储管理', { exact: true }).click()
  const { images, protectedUnknown, protectedRecent, reclaimable } = await (await scan).json()
  assert.equal(images.count, 1)
  assert.equal(protectedUnknown.count + protectedRecent.count, 1)
  assert.equal(reclaimable.images.count, 0)
  await page.getByText('当前没有可清理的媒体。').waitFor()
})
