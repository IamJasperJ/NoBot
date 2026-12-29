import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { type TestContext, test } from 'node:test'
import { fauxAssistantMessage as say } from '@earendil-works/pi-ai'
import { ChatStore } from '../src/chats/store.ts'
import { ChatSession } from '../src/runtime/session.ts'
import { modelFixture } from './model-fixture.ts'

const installModel = modelFixture([{ id: 'timing' }])

const model = 'deepseek/timing'
function setup(t: TestContext) {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  const mock = installModel(t)
  t.after(() => store.close())
  const actor = store.characters.create({ name: '甲' })
  return { store, mock, roster: { actors: [actor.id], muted: [] } }
}

test('Sticky and cooldown timers count one message per follow-up and two per exchange', async (t) => {
  const { store, mock, roster } = setup(t)
  // SillyTavern 1.20.1 checkWorldInfo provides the reference sequences. Only the second scan lacks a keyword hit.
  for (const [sticky, cooldown, follow, ask] of [
    [1, 0, '101111111', '101111111'],
    [3, 0, '111111111', '111111111'],
    [3, 2, '111001110', '110110110'],
    [0, 2, '101010101', '101111111'],
    [0, 3, '100100100', '101010101'],
    [2, 5, '110000011', '100010001'],
    [3, 1, '111011101', '110110110'],
  ] as const) {
    for (const step of [1, 2]) {
      const chat = store.start(1, roster)
      store.lore.add(1, [{ keys: ['rain'], content: 'hit', scanDepth: 1, sticky, cooldown }], chat)
      const session = new ChatSession(store, chat)
      const seen: number[] = []
      session.onPrompt((r) => seen.push(Number(r.placements.some((p) => p.id === 'lore'))))
      mock.setResponses(Array.from({ length: 9 }, (_, i) => say(step === 2 ? 'answer' : i === 0 ? 'dry' : 'rain')))
      for (let i = 0; i < 9; i++) {
        if (!i || step === 2) await session.ask(model, i === 1 ? 'dry' : 'rain')
        else await session.follow(model)
      }
      assert.equal(
        seen.join(''),
        step === 2 ? ask : follow,
        `Unexpected activation sequence for sticky=${sticky}, cooldown=${cooldown}, step=${step}.`,
      )
    }
  }
})

test('Group members see earlier replies while author notes count player turns', async (t) => {
  const { store, mock, roster } = setup(t)
  const b = store.characters.create({ name: '乙' })
  const chat = store.start(
    1,
    { ...roster, actors: [...roster.actors, b.id] },
    {
      mode: 'all',
      authorNote: { text: '第二轮', interval: 2, role: 'system', order: 100, depth: 0 },
    },
  )
  store.lore.add(1, [{ constant: true, content: '第二条', delay: 2 }], chat)
  const session = new ChatSession(store, chat)
  const blocks: string[][] = []
  session.onPrompt((r) =>
    blocks.push(r.placements.map((p) => p.id).filter((id) => id === 'lore' || id === 'authorsNote')),
  )
  mock.setResponses([say('甲一'), say('乙一'), say('甲二'), say('乙二')])
  await session.ask(model, '一')
  await session.ask(model, '二')
  assert.deepEqual(blocks, [[], ['lore'], ['lore', 'authorsNote'], ['lore', 'authorsNote']])
})

test('Lore delays count visible messages beyond the model history limit and skip hidden lines and comments', (t) => {
  const { store, roster } = setup(t)
  let chat = store.start(1, roster)
  store.lore.add(1, [{ constant: true, content: '第八条', delay: 8 }], chat)
  for (let i = 0; i < 7; i++) chat = store.play.append(chat, { kind: 'narrator', text: String(i) }).cursor
  const id = chat.leaf!
  chat = store.play.append(chat, { kind: 'comment', text: '隐藏的第八条' }).cursor
  const show = () =>
    new ChatSession(store, chat, 4, 'visible')
      .preview(model, { type: 'ask', text: '问' })
      .placements.some((p) => p.id === 'lore')
  assert.equal(show(), true)
  chat = store.play.visibility(chat, id, true)
  assert.equal(show(), false)
  chat = store.play.visibility(chat, id, false)
  assert.equal(show(), true)
})

test('Continuing a reply preserves the original expiration of its lore effects', async (t) => {
  const { store, mock, roster } = setup(t)
  const chat = store.start(1, roster)
  store.lore.add(1, [{ keys: ['rain'], content: 'hit', scanDepth: 1, sticky: 3 }], chat)
  const session = new ChatSession(store, chat)
  const seen: boolean[] = []
  session.onPrompt((r) => seen.push(r.placements.some((p) => p.reason === 'sticky')))
  mock.setResponses([say('dry'), say('extra'), say('more'), say('later')])
  await session.ask(model, 'rain')
  await session.extend(model)
  await session.ask(model, 'dry')
  await session.follow(model)
  assert.deepEqual(seen, [false, true, true, false])
})

test('Long cooldowns skip inactive history and count only visible messages across branch segments', (t) => {
  const db = new DatabaseSync(':memory:')
  const store = new ChatStore(db)
  t.after(() => store.close())
  const { id } = store.start(1, { actors: [], muted: [] })
  db.exec(`WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<20000)
    INSERT INTO messages(id,chat_id,role,parent_id,created_at,content)
    SELECT x,${id},'assistant',nullif(x-1,0),x,'text' FROM n;
    UPDATE messages SET excluded=1 WHERE id=41;
    INSERT INTO messages(id,chat_id,role,parent_id,created_at,content) VALUES(20001,${id},'assistant',50,20001,'alt');
    UPDATE chats SET active_leaf_id=20001 WHERE id=${id}`)
  let visited = 0
  db.function('parent', (value) => {
    visited++
    return value
  })
  db.exec('CREATE TEMP VIEW messages AS SELECT id,chat_id,parent(parent_id) AS parent_id,excluded FROM main.messages')
  const chat = store.cursor(id)
  store.prompts.record(10, { turn: 0, entries: ['first'] })
  store.prompts.record(36, { turn: 0, entries: ['first'] })
  store.prompts.record(19998, { turn: 0, entries: ['sibling'] })
  store.prompts.record(20001, { turn: 0, entries: ['last'] })
  const clock = store.prompts.timing(chat, 999999, 0)
  assert.deepEqual(clock.latest, ['last'])
  assert.equal(clock.starts.get('first')?.age, 15)
  assert.equal(clock.starts.has('sibling'), false)
  assert.equal(store.prompts.timing(chat, 0, 999999).length, 50)
  assert.equal(store.prompts.timing({ ...chat, leaf: 20000 }, 999999, 0).starts.get('first')?.age, 19964)
  assert.ok(visited < 24)
})
