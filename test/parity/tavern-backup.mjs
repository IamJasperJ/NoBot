import assert from 'node:assert/strict'
import { test } from 'node:test'
import { tavernKinds } from '../../shared/tavern-import.ts'
import { apiFetch, fixture } from '../../web/test/fixture.mjs'
import { configure, guideCard, reference } from './reference.mjs'

test('The official backup endpoint preserves a selected reply, its alternatives and its speaker in NoBot', {
  timeout: 150000,
}, async (t) => {
  const host = await fixture(t)
  const page = await reference(t, host)
  await configure(page, host.modelURL, guideCard())
  const headers = await page.evaluate(async () => {
    const app = await import('/script.js')
    await app.saveChat({
      chatName: 'Weather',
      force: true,
      withMetadata: { variables: { rain: 'yes' } },
      chatData: [
        { name: 'User', is_user: true, mes: 'Where are we?' },
        { name: 'Guide', is_user: false, mes: 'A garden', swipes: ['A forest', 'A garden'], swipe_id: 1 },
      ],
    })
    // ST can persist the active text before it appends its new swipe slot.
    await app.saveChat({
      chatName: 'Interrupted',
      force: true,
      chatData: [
        { name: 'User', is_user: true, mes: 'What changed?' },
        { name: 'Guide', is_user: false, mes: '', swipes: [''], swipe_id: 0, extra: { model: 'test' } },
        { name: 'Guide', is_user: false, mes: 'Rain', swipes: ['Clear', 'Cloudy'], swipe_id: 2 },
      ],
    })
    return app.getRequestHeaders()
  })
  const zip = await page.request.post(new URL('/api/users/backup', page.url()).href, {
    headers,
    data: { handle: 'default-user' },
  })
  assert.equal(zip.status(), 200)
  const res = await apiFetch(`${host.base}/api/imports/tavern/preview`, {
    method: 'POST',
    headers: { 'X-NoBot': '1', 'Content-Type': 'application/zip' },
    body: await zip.body(),
  })
  const preview = await res.json()
  assert.equal(res.status, 200, JSON.stringify(preview))
  const row = preview.items.find((r) => r.path === 'chats/Guide/Weather.jsonl')
  assert.equal(row?.status, 'ready', JSON.stringify(preview.items.filter((r) => r.kind === 'chats')))
  const result = await host.post('/imports/tavern/commit', { ticket: preview.ticket, kinds: tavernKinds })
  const saved = result.items.find((r) => r.path === row.path)
  assert.equal(saved.status, 'imported')
  const base = `${host.base}/api/worlds/1/chats/${saved.chatId}`
  const chat = await (await apiFetch(base)).json()
  assert.ok(chat.members.some((m) => m.data.name === 'Guide'))
  const replies = await (await apiFetch(`${base}/messages/${chat.cursor.leaf}/alternatives`)).json()
  assert.deepEqual(
    replies.map((r) => r.preview),
    ['A forest', 'A garden'],
  )
  assert.equal(replies[1].id, chat.cursor.leaf)
  const variables = await (await apiFetch(`${base}/variables`)).json()
  assert.deepEqual(variables.entries, [{ characterId: null, name: 'rain', value: 'yes' }])
  const interrupted = result.items.find((r) => r.path === 'chats/Guide/Interrupted.jsonl')
  assert.equal(interrupted?.status, 'imported')
  assert.ok(interrupted.warnings.length >= 2)
  const recovered = `${host.base}/api/worlds/1/chats/${interrupted.chatId}`
  const restored = await (await apiFetch(recovered)).json()
  assert.deepEqual(
    restored.messages.map((row) => row.content),
    ['What changed?', 'Rain'],
  )
  const choices = await (await apiFetch(`${recovered}/messages/${restored.cursor.leaf}/alternatives`)).json()
  assert.deepEqual(
    choices.map((row) => row.preview),
    ['Clear', 'Cloudy', 'Rain'],
  )
  assert.equal(choices[2].id, restored.cursor.leaf)
})
