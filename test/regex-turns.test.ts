import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { type TestContext, test } from 'node:test'
import type { Operation } from '../shared/generation.ts'
import { ChatStore } from '../src/chats/store.ts'
import { importPreset } from '../src/prompt/import.ts'
import { ChatSession } from '../src/runtime/session.ts'

const model = 'compatible/test'

function setup(t: TestContext, size = 3, prefill = false) {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  t.after(() => store.close())
  const rules = [0, 1, 63, 64].map((depth) => ({
    scriptName: `Depth ${depth}`,
    placement: [1, 2],
    promptOnly: true,
    findRegex: 'LINE',
    replaceString: `D${depth}`,
    minDepth: depth,
    maxDepth: depth,
  }))
  const { preset } = importPreset({ main_prompt: 'Start', extensions: { regex_scripts: rules } })
  const saved = store.prompts.create({
    ...preset,
    completion: { continuePrefill: prefill, continuePostfix: '' },
  })
  const actor = store.characters.create({ name: 'Guide' })
  const chat = store.start(
    1,
    { actors: [actor.id], muted: [] },
    { promptPreset: saved.id },
    null,
    Array.from({ length: size }, (_, i) => ({
      role: i % 2 ? ('user' as const) : ('assistant' as const),
      text: `LINE_${i}`,
      timestamp: i + 1,
    })),
  )
  return { store, chat }
}

test('Prompt depth counts the sent question, excludes a retry target, and treats a continuation as a prefix', async (t) => {
  const { store, chat } = setup(t)
  const session = new ChatSession(store, chat, null, 'visible')
  const original = store.timeline.page(chat)
  const check = async (op: Operation, expected: string[]) => {
    const view = await session.previewAsync(model, op)
    assert.deepEqual(
      view.messages.filter((m) => m.role !== 'system').map((m) => m.content),
      expected,
    )
    assert.deepEqual(session.preview(model, op).messages, view.messages)
  }
  await check({ type: 'ask', text: 'LINE_3' }, ['LINE_0', 'LINE_1', 'D1_2', 'D0_3'])
  for (const mode of ['swipe', 'regenerate'] as const)
    await check({ type: 'retry', id: chat.leaf!, mode }, ['D1_0', 'D0_1'])
  await check({ type: 'follow' }, ['LINE_0', 'D1_1', 'D0_2'])
  await check({ type: 'continue' }, ['D1_0', 'D0_1', 'LINE_2'])
  await check({ type: 'follow' }, ['LINE_0', 'D1_1', 'D0_2'])
  assert.deepEqual(store.timeline.page(chat), original)
})

test('A continuation shares its depth origin across pages, lore scanning and the outgoing prefill', async (t) => {
  const { store, chat } = setup(t, 131, true)
  store.lore.add(
    1,
    [
      { keys: ['D0_129'], content: 'original-hit', scanDepth: 2 },
      { keys: ['D0_edited'], content: 'projection-hit', scanDepth: 2 },
    ],
    chat,
  )
  const history = new Map([[chat.leaf! - 1, 'LINE_edited']])
  const session = new ChatSession(store, chat, null, 'visible', { isMobile: false, history })
  const view = await session.previewAsync(model, { type: 'continue' })
  const lines = view.messages.map((m) => m.content)
  assert.ok(lines.includes('original-hit'))
  assert.ok(!lines.includes('projection-hit'))
  assert.ok(lines.includes('D63_66') && lines.includes('D64_65'))
  assert.deepEqual(lines.slice(-2), ['D0_edited', 'LINE_130'])
  assert.equal(store.timeline.page(chat).at(-2)?.content, 'LINE_129')
})
