import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { test } from 'node:test'
import sharp from 'sharp'
import { apiFetch, fixture } from './fixture.mjs'

test('The character list, chat and editor request only small, session-bound avatars', async (t) => {
  const { base, page, post, session } = await fixture(t)
  const urls = []
  for (const name of ['Ada', 'Ben', 'Cara']) {
    const bytes = await sharp(randomBytes(640 * 800 * 3), { raw: { width: 640, height: 800, channels: 3 } })
      .png()
      .toBuffer()
    const response = await apiFetch(`${base}/api/images`, {
      method: 'POST',
      headers: { 'X-NoBot': '1', 'content-type': 'image/png' },
      body: bytes,
    })
    const { url } = await response.json()
    await post('/characters', { name, avatar: url, greeting: 'Hello' })
    urls.push(url)
  }
  const loaded = []
  page.on('request', (req) => {
    const target = new URL(req.url())
    if (target.pathname.startsWith('/api/images/')) loaded.push(target)
  })
  await page.goto(base)
  const nav = (name) => page.locator('nav').getByRole('button', { name, exact: true }).click()
  await nav('角色管理')
  const portraits = page.locator('li.people-row img')
  await portraits.first().waitFor()
  assert.equal(await portraits.count(), 3)
  const widths = await portraits.evaluateAll((nodes) =>
    Promise.all(
      nodes.map(async (img) => {
        await img.decode()
        return img.naturalWidth
      }),
    ),
  )
  assert.deepEqual(widths, [160, 160, 160])
  assert.deepEqual(new Set(loaded.map((url) => url.pathname)), new Set(urls.map((url) => `${url}/avatar`)))
  assert.ok(loaded.every((url) => url.searchParams.get('_session') === session.id))
  await page.getByRole('button', { name: '新对话 · Ada' }).click()
  await page.locator('#chat article .avatar img').waitFor()
  await nav('角色管理')
  await page.getByRole('button', { name: '编辑资料 · Ada', exact: true }).click()
  const portrait = page.locator('.card-portrait img').first()
  await portrait.waitFor()
  assert.ok((await portrait.getAttribute('src')).startsWith(`${urls[0]}/avatar?`))
  assert.ok(loaded.every((url) => url.pathname.endsWith('/avatar')))
})
