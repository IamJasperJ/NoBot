import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { generatedRound } from '../shared/generated-images.ts'
import { actionResult, maxActionInput } from '../shared/plugins.ts'
import { ChatStore } from '../src/chats/store.ts'
import { exportHistory } from '../src/play/exchange.ts'
import { imageHistory } from '../src/plugins/image-input.ts'
import { ChatSession } from '../src/runtime/session.ts'
import { createWorkspace } from '../src/server/workspace.ts'

const image = () => Buffer.from('R0lGODlhAQABAAAAACwAAAAAAQABAAA=', 'base64')

test('Only image results may carry bounded generation text, and legacy rounds keep their shape', () => {
  const images = [`/api/images/${'a'.repeat(64)}`]
  const legacy = { value: 'Bridge', options: {}, result: { images } }
  assert.deepEqual(generatedRound.parse(legacy), legacy)
  assert.equal(actionResult.safeParse({ text: 'Status', generationText: 'Unexpected' }).success, false)
  assert.ok(actionResult.safeParse({ images, generationText: 'a'.repeat(maxActionInput) }).success)
  for (const generationText of [null, 42, '  ', 'a'.repeat(maxActionInput + 1)]) {
    assert.equal(actionResult.safeParse({ images, generationText }).success, false)
  }
})

test('Image history keeps the selected render text across settings changes, redraws and forks', async (t) => {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  const workspace = createWorkspace(store)
  t.after(() => workspace.close())
  const actor = store.characters.create({ name: 'Mina', greeting: 'Shore' })
  const chat = store.start(1, { actors: [actor.id], muted: [] })
  const member = store.participants.summary(chat)[0]!
  const url = store.images.add(image())
  const input = { label: 'Text', images: true, avatars: true, overrides: ['style', 'workflow'] }
  await workspace.plugins.register(
    {
      id: 'art',
      name: 'Art',
      apiVersion: 1,
      version: '1',
      actions: [{ id: 'render', label: 'Render', placement: 'chat', input }],
      settings: ['style', 'workflow'].map((key) => ({ key, label: key, type: 'text', default: '' })),
    },
    () => ({
      activate({ action, config }) {
        action('render', ({ input, overrides }) => ({
          images: [url],
          text: 'Private result note',
          generationText: `${overrides?.style ?? config.style} ${input}`,
        }))
      },
    }),
  )
  const draw = async (args: object) => {
    const start = await workspace.app.request(
      `http://localhost/api/worlds/1/chats/${chat.id}/plugin-actions/art/render/images`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-nobot': '1' },
        body: JSON.stringify({ revision: chat.revision, actor: member.id, input: 'Bridge', ...args }),
      },
    )
    assert.equal(start.status, 202)
    await setImmediate()
    return store.generatedImages.list(chat)[0]!
  }
  await workspace.plugins.update('art', { revision: 0, enabled: true, values: { style: 'Default' } })
  const first = await draw({ overrides: { style: 'Ink', workflow: 'Private workflow' } })
  await workspace.plugins.update('art', { revision: 1, enabled: true, values: { style: 'Watercolor' } })
  const next = await draw({ id: first.id, repeat: true })
  assert.deepEqual(
    next.rounds.map((round) => round.value),
    ['Bridge', 'Bridge'],
  )
  assert.equal(imageHistory(store, chat, 'art')[0]?.generationText, 'Watercolor Bridge')
  store.generatedImages.select(chat, first.id, 0)
  const selected = [{ value: 'Bridge', generationText: 'Ink Bridge', char: 'Mina', user: 'User', origin: 'menu' }]
  assert.deepEqual(imageHistory(store, chat, 'art'), selected)
  assert.deepEqual(imageHistory(store, chat, 'other'), [])
  assert.deepEqual(imageHistory(store, await store.files.fork(chat), 'art'), selected)
  const version = store.saveVersion(chat)
  const restored = await store.files.restore({ world: 1, version, title: 'Restored' })
  assert.deepEqual(imageHistory(store, restored, 'art'), selected)
  assert.doesNotMatch(await new Response(exportHistory(store, restored, 'jsonl')).text(), /Ink Bridge|Private workflow/)
})

test('Image hooks see the request branch on retry, not future or unselected rounds', async (t) => {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  const workspace = createWorkspace(store)
  t.after(() => workspace.close())
  const actor = store.characters.create({ name: 'Mina' })
  const chat = store.start(1, { actors: [actor.id], muted: [] }, {}, null, [
    { role: 'user', text: 'Question', timestamp: 1 },
    { role: 'assistant', text: 'Answer', timestamp: 2 },
    { role: 'user', text: 'Next', timestamp: 3 },
  ])
  const [question, answer] = store.timeline.page(chat)
  const url = store.images.add(image())
  const add = (anchorId: number, generationText?: string) =>
    store.generatedImages.append(
      chat,
      { id: randomUUID(), anchorId, messageId: anchorId, pluginId: 'art', actionId: 'render', createdAt: anchorId },
      { value: 'Original', options: {}, result: { images: [url], ...(generationText && { generationText }) } },
    )
  add(question!.id)
  add(answer!.id, 'Future')
  await workspace.plugins.register(
    {
      id: 'art',
      name: 'Art',
      apiVersion: 1,
      version: '1',
      actions: [{ id: 'render', label: 'Render', placement: 'message', input: { label: 'Text', images: true } }],
    },
    () => ({
      activate({ action, imagePrompt }) {
        action('render', () => ({ images: [url] }))
        imagePrompt('image-history', (rows) => rows.map((row) => row.generationText ?? row.value).join('/'))
      },
    }),
  )
  await workspace.plugins.update('art', { revision: 0, enabled: true, values: {} })
  const session = new ChatSession(store, chat)
  const current = session.preview('compatible/test', { type: 'ask', text: 'Continue' })
  assert.match(JSON.stringify(current.messages), /Original\/Future/)
  assert.deepEqual(current.pluginChanges, [
    { plugin: 'art', action: 'add', block: 'hook/image-history', after: 'Original/Future'.length },
  ])
  const retry = session.preview('compatible/test', { type: 'retry', id: answer!.id })
  assert.match(JSON.stringify(retry.messages), /Original/)
  assert.doesNotMatch(JSON.stringify(retry.messages), /Future/)
  const prior = store.switchTo(chat, question!.id, false).cursor
  assert.equal(imageHistory(store, prior, 'art').length, 1)
  assert.deepEqual(imageHistory(store, chat, 'art'), [])
  const hidden = store.play.visibility(prior, question!.id, true)
  assert.deepEqual(imageHistory(store, hidden, 'art'), [])
})
