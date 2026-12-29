import assert from 'node:assert/strict'
import { test } from 'node:test'
import { contentText } from '@earendil-works/pi-ai'
import { exportHistory, readHistory } from '../src/play/exchange.ts'
import { setup } from './hook-fixture.ts'

test('Stored templates survive display rules and forks while frozen text survives edits on other branches', async (t) => {
  const { store, db, a } = setup(t)
  const start = store.start(1, { actors: [a.id], muted: [] })
  const text = 'Hello {{char}}'
  const chat = store.play.append(start, { kind: 'player', text }).cursor
  const page = () => store.timeline.page(chat)[0]
  const source = (id: number) => db.prepare('SELECT original FROM message_sources WHERE message_id=?').get(id)?.original
  assert.equal(source(chat.leaf!), text)
  store.characters.update(a.id, { name: 'B' })
  assert.partialDeepStrictEqual(page(), { content: text, displayContent: 'Hello A' })
  const rule = store.regex.change(chat, 0, undefined, {
    scope: 'display',
    role: 'user',
    name: 'Address',
    pattern: 'Hello A',
    replacement: 'Dear {{char}}',
    flags: 'g',
    priority: 1,
    enabled: true,
  })
  assert.partialDeepStrictEqual(page(), { content: text, displayContent: 'Dear B' })
  const before = await new Response(exportHistory(store, chat, 'jsonl')).text()
  assert.doesNotMatch(before, /Dear B/)
  assert.partialDeepStrictEqual(JSON.parse(before.split('\n')[1]!), { mes: text, nobot_rendered: 'Hello A' })
  store.regex.change(chat, rule.revision, rule.rules[0]!.id)
  assert.partialDeepStrictEqual(page(), { content: text, displayContent: 'Hello A' })
  const copy = await store.files.fork(chat)
  assert.equal(source(copy.leaf!), text)
  const edited = store.edit(copy, copy.leaf!, 'Goodbye {{char}}').cursor
  assert.partialDeepStrictEqual(store.timeline.page(edited)[0], {
    content: 'Goodbye {{char}}',
    displayContent: 'Goodbye B',
  })
  assert.equal(contentText(store.transcript(edited)[0]!.content), 'Goodbye B')
  const cleared = store.edit(edited, edited.leaf!, 'plain').cursor
  assert.equal(source(cleared.leaf!), undefined)
  assert.equal(store.timeline.page(cleared)[0]?.displayContent, undefined)
  assert.equal(page()?.displayContent, 'Hello A')
  store.remove(chat)
  assert.equal(source(chat.leaf!), undefined)
})

test('JSONL expands only public names in external dialogue and preserves each frozen swipe without re-evaluating it', async (t) => {
  const { store, a, b } = setup(t)
  const roster = { actors: [a.id], player: b.id, muted: [] }
  const source = '{{char}} and {{user}} {{description}} {{setvar::bad::1}}'
  const chosen = '{{char}} sees {{user}}'
  const alternative = '{{user}} first'
  const external = [
    { is_user: true, name: 'B', mes: source },
    { is_user: false, name: 'A', mes: chosen, swipes: [alternative, chosen], swipe_id: 1 },
    { is_user: true, name: 'B', mes: '{{user}}', nobot_rendered: '{{char}}' },
  ]
    .map((row) => JSON.stringify(row))
    .join('\n')
  const chat = store.start(1, roster, {}, null, readHistory(external))
  const lines = store.timeline.page(chat)
  assert.partialDeepStrictEqual(lines[0], {
    content: source,
    displayContent: 'A and B {{description}} {{setvar::bad::1}}',
  })
  assert.deepEqual(store.variables.read(chat).entries, [])
  assert.partialDeepStrictEqual(lines[1], { content: chosen, displayContent: 'A sees B' })
  assert.partialDeepStrictEqual(lines[2], { content: '{{user}}', displayContent: '{{char}}' })
  const plain = await new Response(exportHistory(store, chat, 'jsonl')).text()
  assert.doesNotMatch(plain, /first|secret-a/)
  const withVariants = await new Response(exportHistory(store, chat, 'jsonl', true)).text()
  const row = JSON.parse(withVariants.split('\n')[2]!)
  assert.deepEqual(row.swipes, [alternative, chosen])
  assert.deepEqual(
    row.swipe_info.map((s: { nobot_rendered: string }) => s.nobot_rendered),
    ['B first', 'A sees B'],
  )
  assert.doesNotMatch(withVariants, /secret-a|secret-b/)
  store.characters.update(b.id, { name: 'C' })
  const restored = store.start(1, roster, {}, null, readHistory(withVariants))
  const selected = store.timeline.page(restored)[1]!
  const other = store.alternatives(restored, selected.id).find((r) => r.id !== selected.id)!
  assert.equal(selected.displayContent, 'A sees B')
  const switched = store.switchTo(restored, other.id).cursor
  assert.partialDeepStrictEqual(store.timeline.page(switched).at(-1), {
    content: alternative,
    displayContent: 'B first',
  })
  assert.equal(contentText(store.transcript(switched).at(-1)!.content), 'B first')
})

test('A small JSONL import cannot amplify its templates beyond the batch budget', (t) => {
  const { store, db } = setup(t)
  const history = readHistory('{"role":"user","mes":"X{{space::79000}}"}\n'.repeat(128))
  assert.throws(() => store.start(1, { actors: [], muted: [] }, {}, null, history), {
    code: 'PROMPT_EXPANSION_TOO_LARGE',
  })
  assert.equal(db.prepare('SELECT count(*) n FROM message_sources').get()?.n, 0)
  assert.equal(db.prepare('SELECT count(*) n FROM messages').get()?.n, 0)
})
