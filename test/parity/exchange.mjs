import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readConversations } from '../../src/play/exchange.ts'
import { fixture } from '../../web/test/fixture.mjs'
import { configure, guideCard, reference } from './reference.mjs'

test('External chat formats preserve the reference conversations, authors and alternatives', {
  timeout: 150000,
}, async (t) => {
  const host = await fixture(t)
  const page = await reference(t, host)
  await configure(page, host.modelURL, guideCard())
  const files = [
    {
      data_visible: [
        [null, 'Greeting'],
        ['Hi', 'Hey'],
      ],
    },
    { messages: [{ userId: '1', msg: 'Hi' }, { msg: 'Hey' }] },
    {
      savedsettings: { chatname: 'User', chatopponent: 'Guide||$||Others' },
      prompt: 'Start',
      actions: ['{{[INPUT]}} Hi', '{{[OUTPUT]}} Hey'],
    },
    {
      type: 'risuChat',
      data: {
        message: [
          { role: 'user', data: 'Hi', time: 1000 },
          { role: 'char', data: 'Hey', time: 2000 },
        ],
      },
    },
    {
      histories: {
        histories: ['A', 'B'].map((text) => ({
          msgs: [
            { src: { is_human: true }, text: 'Hi' },
            { src: { is_human: false }, text },
          ],
        })),
      },
    },
    { name: 'Guide', is_user: false, mes: { message: 'Hi' }, swipes: [{ message: 'Hi' }, { message: 'Hey' }] },
  ]
  for (const [index, file] of files.entries()) {
    const format = 'mes' in file ? 'jsonl' : 'json'
    const source = JSON.stringify(file, null, format === 'json' ? 2 : 0)
    const expected = await page.evaluate(
      async ({ source, format, index }) => {
        const s = await import('/script.js')
        const avatar_url = s.characters[s.this_chid].avatar
        const body = new FormData()
        body.append('avatar_url', avatar_url)
        body.append('user_name', 'User')
        body.append('character_name', 'Guide')
        body.append('file_type', format)
        body.append('avatar', new File([source], `archive${index}.${format}`, { type: 'application/json' }))
        const response = await fetch('/api/chats/import', {
          method: 'POST',
          headers: s.getRequestHeaders({ omitContentType: true }),
          body,
        })
        if (!response.ok) throw Error(`Reference import failed ${response.status}`)
        const { fileNames } = await response.json()
        if (!fileNames?.length) throw Error(`Reference rejected chat ${index}`)
        return Promise.all(
          fileNames.map(async (name) => {
            const r = await fetch('/api/chats/get', {
              method: 'POST',
              headers: s.getRequestHeaders(),
              body: JSON.stringify({ avatar_url, file_name: name.replace(/\.jsonl$/, '') }),
            })
            const rows = await r.json()
            return rows.filter((x) => x.mes !== undefined).map((x) => [x.is_user, x.name, x.mes, x.swipes ?? null])
          }),
        )
      },
      { source, format, index },
    )
    const actual = readConversations(source, true).map((c) =>
      c.messages.map((m) => [
        m.role === 'user',
        m.name ?? (m.role === 'user' ? 'User' : 'Guide'),
        m.text,
        m.swipes?.items.map((i) => i.text) ?? null,
      ]),
    )
    assert.deepEqual(actual, expected, `chat format ${index}`)
  }
})
