import assert from 'node:assert/strict'
import { dirname } from 'node:path'
import { test } from 'node:test'
import { ChatStore } from '../../src/chats/store.ts'
import { openLocalDatabase } from '../../src/storage/database.ts'
import { fixture } from './fixture.mjs'

test('A private media-only turn loads authenticated WAV ranges and browses images without exposing empty model content', async (t) => {
  const { page, base } = await fixture(t, undefined, (folder) => {
    const store = new ChatStore(openLocalDatabase('nobot', dirname(folder)))
    try {
      const bytes = Buffer.alloc(16044)
      Buffer.from(
        '52494646a43e000057415645666d74201000000001000100401f0000803e00000200100064617461803e0000',
        'hex',
      ).copy(bytes)
      const clip = store.clips.add(bytes, 'audio')
      const image = store.images.add(Buffer.from('R0lGODlhAQABAAAAACwAAAAAAQABAAA=', 'base64'))
      const actor = store.characters.create({ name: 'Reader' })
      store.start(1, { actors: [actor.id], muted: [] }, {}, undefined, [
        { role: 'user', text: 'What did you hear?', timestamp: 1 },
        { role: 'assistant', text: '', name: 'Reader', timestamp: 2, gallery: { urls: [clip, image], index: 0 } },
      ])
    } finally {
      store.close()
    }
  })
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  await page.goto(base)
  const line = page.locator('article[data-excluded="true"]')
  const audio = line.locator('audio')
  await audio.waitFor()
  assert.equal(await audio.getAttribute('preload'), 'none')
  const range = page.waitForResponse((r) => r.url().includes('/api/clips/audio/'))
  await audio.evaluate((node) => {
    node.preload = 'metadata'
    node.load()
  })
  const response = await range
  assert.ok([200, 206].includes(response.status()))
  await page.waitForFunction(() => document.querySelector('audio')?.duration === 1)
  assert.equal(await line.getByRole('button', { name: '设为会话背景' }).count(), 0)
  await line.getByRole('button', { name: '下一个媒体文件' }).click()
  await line.locator('img[src^="/api/images/"]').waitFor()
  await line.getByRole('button', { name: '上一张配图' }).click()
  await audio.waitFor()
  assert.deepEqual(errors, [])
})
