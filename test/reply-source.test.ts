import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fauxText, fauxThinking, fauxAssistantMessage as say } from '@earendil-works/pi-ai'
import { ChatSession } from '../src/runtime/session.ts'
import { model, setup } from './hook-fixture.ts'

test('Plugin reply scans are branch-specific and omit imports, local messages and non-public model data', async (t) => {
  const { store, a, mock } = setup(t)
  const actor = store.characters.update(a.id, { greeting: 'entry:opening' })
  const chat = store.start(1, { actors: [actor.id], muted: [] })
  const collect = (cursor: typeof chat, after?: number) => store.timeline.replies(cursor).scan('ENTRY:', after)
  assert.deepEqual(collect(chat).rows, [])
  const local = store.play.append(chat, {
    kind: 'character',
    text: 'entry:local',
    target: store.participants.list(chat)[0]!.id,
  }).cursor
  assert.deepEqual(collect(local).rows, [])
  const session = new ChatSession(store, local)
  const frames: string[][] = []
  store.hooks.use('blocks', ({ replies }) => {
    frames.push(replies!.scan('entry:').rows.map((r) => r.text))
  })
  mock.setResponses([say([fauxThinking('entry:private'), fauxText('entry:one')]), say('entry:two')])
  await session.ask(model, 'entry:user')
  const one = session.currentChat!
  assert.deepEqual(collect(one).rows, [{ id: one.leaf, text: 'entry:one' }])
  session.preview(model, { type: 'ask', text: 'next' })
  assert.deepEqual(frames.at(-1), ['entry:one'])
  await session.retry(model, one.leaf!)
  const two = session.currentChat!
  assert.deepEqual(frames.at(-1), [])
  assert.deepEqual(collect(two, one.leaf!), { incremental: false, rows: [{ id: two.leaf, text: 'entry:two' }] })
  assert.deepEqual(collect(two, two.leaf!), { incremental: true, rows: [] })
  const copy = await store.files.fork(two)
  assert.deepEqual(collect(copy).rows, [{ id: copy.leaf, text: 'entry:two' }])
  const hidden = store.play.visibility(two, two.leaf!, true)
  assert.deepEqual(collect(hidden).rows, [])
  const restored = store.switchTo(hidden, one.leaf!).cursor
  assert.deepEqual(collect(restored).rows, [{ id: one.leaf, text: 'entry:one' }])
})
