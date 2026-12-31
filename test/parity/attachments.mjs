import assert from 'node:assert/strict'
import { test } from 'node:test'
import { apiFetch, fixture } from '../../web/test/fixture.mjs'
import { reference } from './reference.mjs'

test('Text and Markdown follow ST file ordering for previews and saved history', { timeout: 150000 }, async (t) => {
  const host = await fixture(t)
  const ref = await reference(t, host)
  const files = [
    { name: 'Scene.md', text: '# Scene' },
    { name: 'Notes.txt', text: 'Example note' },
  ]
  const text = 'Read this'
  const expected = await ref.evaluate(
    async ({ files, text }) => {
      const { appendFileContent } = await import('/scripts/chats.js')
      return appendFileContent({ extra: { files } }, text)
    },
    { files, text },
  )
  const { page, post, base } = host
  await post('/app-settings', { model: 'compatible/test' }, 'PATCH')
  const chat = await post('/worlds/1/chats', { roster: { actors: [], muted: [] }, options: {} })
  const path = `/worlds/1/chats/${chat.id}`
  const read = async () => (await apiFetch(`${base}/api${path}`)).json()
  const preview = async (operation) =>
    post(`${path}/prompt-preview`, { revision: (await read()).cursor.revision, operation })
  const initial = await preview({ type: 'ask', text, files })
  assert.equal(initial.messages.at(-1).content, expected)
  await page.goto(base)
  await page.locator('.draft').fill(text)
  await page.locator('input[accept=".txt,.md,.markdown"]').setInputFiles(
    files.map((f) => ({
      name: f.name,
      mimeType: 'text/plain',
      buffer: Buffer.from(f.text),
    })),
  )
  await page.getByRole('button', { name: '移除附件 Scene.md' }).waitFor()
  const button = (name) => page.getByRole('button', { name, exact: true })
  await button('写作工具').click()
  await button('只写入我的台词').click()
  await page.locator('button[type=submit][aria-label="只写入我的台词"]').click()
  const item = page.locator('article .text-file').last()
  await item.getByText(/Notes.txt/).click()
  await page.getByText('Example note', { exact: true }).waitFor()
  const file = page.waitForEvent('download')
  await button('下载附件').click()
  assert.equal((await file).suggestedFilename(), 'Notes.txt')
  await page.keyboard.press('Escape')
  const next = () => preview({ type: 'ask', text: 'Next' })
  assert.ok((await next()).messages.some((m) => m.content === expected))
  await item.getByText('从上下文排除附件').click()
  await item.getByText('恢复附件到上下文').waitFor()
  assert.ok((await next()).messages.some((m) => m.content === '# Scene\n\nRead this'))
  assert.doesNotMatch(JSON.stringify(await read()), /Example note/)
})
