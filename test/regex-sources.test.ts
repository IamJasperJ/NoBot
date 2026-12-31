import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { type TestContext, test } from 'node:test'
import { fauxAssistantMessage as say } from '@earendil-works/pi-ai'
import { ChatStore } from '../src/chats/store.ts'
import { importPreset } from '../src/prompt/import.ts'
import { ChatSession } from '../src/runtime/session.ts'

function setup(t: TestContext, rules: unknown[], budget = 0) {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  t.after(() => store.close())
  const { preset } = importPreset({ main_prompt: 'Main', extensions: { regex_scripts: rules } })
  const saved = store.prompts.create({ ...preset, loreBudget: budget })
  const actor = store.characters.create({ name: 'Ada' })
  const chat = store.start(1, { actors: [actor.id], muted: [] }, { promptPreset: saved.id })
  const speaker = store.participants.list(chat)[0]!
  return { store, chat, speaker }
}

const request = { type: 'ask' as const, text: 'Next' }
const model = 'compatible/demo'

test('Imported world rules require promptOnly while mixed dialogue sources and native rules remain usable', async (t) => {
  const plain = { placement: [5], findRegex: 'seed', replaceString: 'forbidden' }
  const { store, chat } = setup(t, [
    plain,
    { ...plain, markdownOnly: true },
    { ...plain, placement: [1, 5], replaceString: 'chat' },
    { ...plain, findRegex: 'sky', replaceString: 'cloud', promptOnly: true, markdownOnly: true },
  ])
  const { rules } = store.regex.list(chat).preset!
  assert.deepEqual(
    rules.map((r) => r.sources),
    [[], [], ['user'], ['world']],
  )
  assert.equal(rules[0]!.problem, 'placement')
  assert.equal(rules[1]!.worldSkipped, true)
  assert.equal(rules[2]!.partial, true)
  store.lore.add(1, [{ constant: true, content: 'seed sky river' }], chat)
  store.regex.change(chat, 0, undefined, {
    name: 'Native',
    scope: 'context',
    role: 'world',
    pattern: 'river',
    replacement: 'water',
    priority: 1,
    flags: '',
    enabled: true,
  })
  const view = await new ChatSession(store, chat).previewAsync(model, { type: 'ask', text: 'seed' })
  assert.match(JSON.stringify(view.messages), /seed cloud water/)
  assert.match(view.messages.at(-1)!.content, /chat/)
  assert.equal(store.lore.list(1, chat)[0]!.content, 'seed sky river')
})

test('Hidden lines share visible depth across pages and the incremental refresh window', (t) => {
  const { store, chat } = setup(t, [])
  const first = store.play.append(chat, { kind: 'player', text: 'first' }).cursor
  const hidden = store.play.append(first, { kind: 'comment', text: 'note' }).cursor
  const last = store.play.append(hidden, { kind: 'player', text: 'last' }).cursor
  store.regex.change(last, 0, undefined, {
    name: 'Earlier line',
    role: 'user',
    scope: 'display',
    minDepth: 1,
    maxDepth: 1,
    pattern: 'first',
    replacement: 'previous',
    flags: '',
    priority: 1,
    enabled: true,
  })
  assert.deepEqual(
    store.timeline.page(last).map((row) => row.displayDepth),
    [1, 1, 0],
  )
  assert.equal(store.timeline.page(last, hidden.leaf!, 1)[0]?.displayContent, 'previous')
  assert.equal(store.timeline.displayWindow(last, 1, 1), 3)
})

test('World information is projected after recursion. Depth is defined only for depth injections', async (t) => {
  const { store, chat } = setup(t, [
    { placement: [5], promptOnly: true, findRegex: 'seed', replaceString: 'bloom', minDepth: 2, maxDepth: 2 },
    { placement: [5], promptOnly: true, findRegex: 'drop', replaceString: '' },
  ])
  store.lore.add(
    1,
    [
      { constant: true, content: 'seed' },
      { constant: true, content: 'seed', position: 'depth', depth: 1 },
      { constant: true, content: 'seed', position: 'depth', depth: 2 },
      { constant: true, content: 'drop', title: 'Empty' },
      { keys: ['seed'], content: 'original-hit' },
      { keys: ['bloom'], content: 'replacement-hit' },
    ],
    chat,
  )
  const original = store.lore.list(1, chat)
  const session = new ChatSession(store, chat, null, 'visible')
  const preview = await session.previewAsync(model, request)
  const body = preview.messages.map((m) => m.content).join('\n')
  assert.equal(body.match(/bloom/g)?.length, 2)
  assert.equal(body.match(/seed/g)?.length, 1)
  assert.match(body, /original-hit/)
  assert.doesNotMatch(body, /drop|replacement-hit/)
  assert.ok(preview.excluded.some((item) => item.reason === 'regex' && item.label === 'Empty'))
  assert.deepEqual(session.preview(model, request).messages, preview.messages)
  assert.deepEqual(store.lore.list(1, chat), original)
})

test('The book budget counts activated text and the final context counts its projected size', async (t) => {
  const { store, chat } = setup(
    t,
    [
      { placement: [5], promptOnly: true, findRegex: 'seed', replaceString: 'flower '.repeat(500) },
      { placement: [5], promptOnly: true, findRegex: '/large.*/', replaceString: 'small' },
    ],
    40,
  )
  store.lore.add(
    1,
    [
      { constant: true, content: 'seed', priority: 200 },
      { constant: true, content: 'large '.repeat(500), title: 'Large' },
    ],
    chat,
  )
  const view = await new ChatSession(store, chat).previewAsync(model, request)
  assert.ok(view.excluded.some((e) => e.reason === 'loreBudget' && e.label === 'Large'))
  assert.ok(view.placements.some((p) => p.id === 'lore' && p.tokens > 40))
  assert.match(JSON.stringify(view.messages), /flower/)
  assert.doesNotMatch(JSON.stringify(view.messages), /small/)
})

test('Command output and public reasoning use separate display and prompt projections without leaking provider data', async (t) => {
  const rules = [
    [3, 'command'],
    [6, 'public'],
  ].flatMap(([source, label]) =>
    ['display', 'context'].map((scope) => ({
      placement: [source],
      findRegex: '/sample/g',
      replaceString: `${label}-${scope}`,
      markdownOnly: scope === 'display',
      promptOnly: scope === 'context',
    })),
  )
  const { store, chat, speaker } = setup(t, rules)
  const first = store.play.append(chat, { kind: 'narrator', text: 'sample scene' }).cursor
  const second = store.play.append(first, { kind: 'character', target: speaker.id, text: 'sample actor' }).cursor
  const third = store.play.append(second, { kind: 'comment', text: 'sample private' }).cursor
  const text = '<think>sample</think> sample'
  const reply = say([
    { type: 'thinking', thinking: 'sensitive sample' },
    { type: 'text', text },
  ])
  const current = store.saveRound(
    third,
    { role: 'user', content: 'sample', timestamp: 1 },
    [{ speaker, steps: [reply] }],
    1,
  )
  const lines = store.timeline.page(current)
  assert.deepEqual(
    lines.map((line) => line.displayContent),
    [
      'command-display scene',
      'command-display actor',
      'command-display private',
      undefined,
      '<think>public-display</think> sample',
    ],
  )
  assert.equal(lines.at(-1)?.content, text)
  assert.doesNotMatch(JSON.stringify(lines), /sensitive/)
  for (const mode of ['visible', 'full'] as const) {
    const session = new ChatSession(store, current, null, mode)
    const preview = await session.previewAsync(model, request)
    const body = JSON.stringify(preview.messages)
    assert.match(body, /command-context scene/)
    assert.match(body, /command-context actor/)
    assert.match(body, /<think>public-context<\/think> sample/)
    assert.doesNotMatch(body, /sensitive|private|display/)
    assert.deepEqual(session.preview(model, request).messages, preview.messages)
  }
  store.regex.setPaused(current, 0, true)
  assert.ok(store.timeline.page(current).every((line) => line.displayContent === undefined))
})

test('Source regex honors edits independently of destination, projection cache and history mode', async (t) => {
  const common = { placement: [1], findRegex: '/seed/g', replaceString: 'new' }
  const { store, chat } = setup(t, [
    { ...common, findRegex: 'new', replaceString: 'ordered', markdownOnly: true },
    common,
    { ...common, findRegex: 'second', replaceString: 'always', runOnEdit: true, minDepth: 4 },
    { ...common, findRegex: 'third', replaceString: 'screen', markdownOnly: true, runOnEdit: false },
    { ...common, findRegex: 'third', replaceString: 'model', promptOnly: true, runOnEdit: false },
  ])
  const text = 'seed second third'
  const first = store.play.append(chat, { kind: 'player', text }).cursor
  assert.equal(store.timeline.page(first)[0]!.displayContent, 'ordered always screen')
  const edited = store.edit(first, first.leaf!, text).cursor
  const second = store.play.append(edited, { kind: 'player', text }).cursor
  assert.deepEqual(
    store.timeline.page(second).map((m) => m.displayContent),
    ['seed always screen', 'ordered always screen'],
  )
  for (const mode of ['visible', 'full'] as const) {
    const session = new ChatSession(store, second, null, mode)
    const body = JSON.stringify((await session.previewAsync(model, request)).messages)
    assert.match(body, /seed always model/)
    assert.match(body, /new always model/)
    assert.doesNotMatch(body, /screen/)
  }
})

test('Editing public reasoning leaves body and transcript intact and restores metadata with versions', async (t) => {
  const { store, chat, speaker } = setup(t, [
    { placement: [6], findRegex: 'sample', replaceString: 'never', runOnEdit: false },
    { placement: [6], findRegex: 'sample', replaceString: 'shown', runOnEdit: true },
  ])
  const initial = store.saveRound(
    chat,
    { role: 'user', content: 'Go', timestamp: 1 },
    [
      {
        speaker,
        steps: [
          say([
            { type: 'thinking', thinking: 'private' },
            { type: 'text', text: 'reply' },
          ]),
        ],
      },
    ],
    1,
  )
  const id = initial.leaf!
  const before = store.transcript(initial)
  const edited = store.edit(initial, id, { reasoning: 'sample' }).cursor
  const line = store.timeline.page(edited).at(-1)!
  assert.equal(line.editedAt, null)
  assert.deepEqual(line.reasoning, { text: 'sample', edited: true, display: 'shown' })
  assert.deepEqual(store.transcript(edited), before)
  assert.doesNotMatch(JSON.stringify(line), /private/)
  const preview = await new ChatSession(store, edited).previewAsync(model, request)
  assert.doesNotMatch(JSON.stringify(preview.messages), /sample|private|shown/)
  assert.throws(() => store.edit(edited, line.parentId!, { reasoning: 'reject' }), { code: 'INVALID_CHAT_REPLY' })
  const deleted = store.edit(edited, id, { reasoning: '', text: 'updated' }).cursor
  assert.equal(store.timeline.page(deleted).at(-1)!.reasoning, undefined)
  const version = store.versions(1, deleted.id)[0]!.id
  const copy = await store.files.restore({ world: 1, version, title: 'Copy' })
  assert.partialDeepStrictEqual(store.timeline.page(copy).at(-1), { content: 'reply', reasoning: { text: 'sample' } })
})
