import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { type TestContext, test } from 'node:test'
import { fauxAssistantMessage as say } from '@earendil-works/pi-ai'
import { operation } from '../shared/generation.ts'
import { maxTextBytes, textFiles } from '../shared/text-files.ts'
import { ChatStore } from '../src/chats/store.ts'
import { exportHistory, readChatFile } from '../src/play/exchange.ts'
import { ChatSession } from '../src/runtime/session.ts'
import { modelFixture } from './model-fixture.ts'

const install = modelFixture([{ id: 'test', contextWindow: 8192 }])
const files = [
  { name: 'Scene.md', text: '# {{char}}' },
  { name: 'notes.txt', text: '秘密' },
]
const input = { type: 'ask' as const, text: 'Question', files }
function setup(t: TestContext) {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  t.after(() => store.close())
  const chat = store.start(1, { actors: [], muted: [] })
  return { store, chat }
}

test('Text attachments are UTF-8 byte bounded, local data only, and may be sent alone', () => {
  assert.ok(operation.safeParse({ ...input, text: '' }).success)
  assert.ok(!operation.safeParse({ ...input, text: '', files: [{ ...files[0], excluded: true }] }).success)
  for (const file of [
    { name: 'my.js', text: 'x' },
    { name: '../a.txt', text: 'x' },
    { name: 'a.txt', text: '\0' },
    { name: 'a.md', text: 'a', url: 'https://example.org' },
    { name: 'a.md', text: '字'.repeat(maxTextBytes / 2) },
  ])
    assert.ok(!textFiles.safeParse([file]).success)
  assert.ok(!textFiles.safeParse([...files, ...files, ...files]).success)
  assert.throws(() => readChatFile(JSON.stringify({ role: 'assistant', mes: 'x', nobot_files: files })))
})

test('File content is literal, measured in previews and sent without modifying the saved caption', async (t) => {
  const fake = install(t)
  const { store, chat } = setup(t)
  const session = new ChatSession(store, chat)
  const model = 'deepseek/test'
  const expected = '# {{char}}\n\n秘密\n\nQuestion'
  const preview = await session.previewAsync(model, input)
  assert.equal(preview.messages.at(-1)?.content, expected)
  fake.setResponses([
    (ctx) => {
      assert.ok(JSON.stringify(ctx.messages).includes(JSON.stringify(expected)))
      return say('Done')
    },
  ])
  await session.generate(model, input)
  const current = session.currentChat!
  const [line] = store.timeline.page(current)
  assert.equal(line!.content, input.text)
  assert.equal(line!.files?.[1]?.bytes, 6)
  assert.doesNotMatch(JSON.stringify(line), /秘密/)
  assert.equal(store.metadata.file(current, line!.id, 1).text, '秘密')
  for (const mode of ['visible', 'full'] as const) {
    const next = new ChatSession(store, current, null, mode).preview(model, { type: 'ask', text: 'Next' })
    assert.ok(next.messages.some((m) => m.content === expected))
  }
  assert.throws(() =>
    new ChatSession(store, current).preview(model, {
      ...input,
      files: [{ name: 'big.txt', text: 'word '.repeat(20000) }],
    }),
  )
})

test('Changing files respects branch access, revision, rollback and explicit JSONL export', async (t) => {
  const { store, chat } = setup(t)
  const first = store.play.append(chat, { kind: 'player', text: '', files }).cursor
  const id = first.leaf!
  const hidden = store.editFile(first, id, { index: 1, action: 'exclude' })
  assert.throws(() => store.editFile(first, id, { index: 1, action: 'include' }), { code: 'STALE_CHAT' })
  assert.throws(() => store.editFile(hidden, id, { index: 0, action: 'remove' }), { code: 'TEXT_FILE_REQUIRED' })
  const preview = new ChatSession(store, hidden).preview('compatible/test', { type: 'ask', text: 'Check' })
  assert.doesNotMatch(JSON.stringify(preview.messages), /秘密/)
  const restored = store.editFile(hidden, id, { index: 1, action: 'include' })
  const removed = store.editFile(restored, id, { index: 1, action: 'remove' })
  assert.throws(() => store.metadata.file(removed, id, 1), { code: 'TEXT_FILE_NOT_FOUND' })
  const version = store.versions(1, chat.id)[0]!.id
  const copy = await store.files.restore({ world: 1, version, title: 'Copy' })
  assert.throws(() => store.metadata.file(copy, id, 0), { code: 'TEXT_FILE_NOT_FOUND' })
  assert.equal(store.metadata.file(copy, copy.leaf!, 1).text, '秘密')
  const json = (metadata: boolean) => new Response(exportHistory(store, copy, 'jsonl', false, false, metadata)).text()
  assert.doesNotMatch(await json(false), /秘密|Scene\.md/)
  assert.equal(readChatFile(await json(true)).messages[0]!.metadata?.nobot_files?.[1]?.text, '秘密')
})
