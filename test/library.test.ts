import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { type TestContext, test } from 'node:test'
import { localReply } from '../src/chats/message.ts'
import { type ChatCursor, ChatStore } from '../src/chats/store.ts'
import { createWorkspace } from '../src/server/workspace.ts'

function setup(t: TestContext) {
  const db = new DatabaseSync(':memory:')
  const store = new ChatStore(db)
  const api = createWorkspace(store)
  t.after(() => api.close())
  const call = (path: string, method = 'GET', data?: unknown) =>
    api.app.request(`http://localhost/api${path}`, {
      method,
      headers: { 'X-NoBot': '1', 'Content-Type': 'application/json' },
      body: data ? JSON.stringify(data) : undefined,
    })
  return { db, store, call }
}

const message = (text: string) => ({ role: 'user' as const, content: text, timestamp: 1 })
test('Chat and character pagination preserves ordering across ties, pins, archives, and world filters', async (t) => {
  const { db, store, call } = setup(t)
  const ids = Array.from(
    { length: 7 },
    (_, i) => store.characters.create({ name: '海港', tags: [i % 2 ? '夜' : '日'], description: '甲'.repeat(9000) }).id,
  )
  store.characters.setArchived(ids[5]!, true)
  const other = store.worlds.create('他乡')
  const remote = store.start(other.id, { actors: [], muted: [], player: null })
  for (let i = 0; i < 8; i++)
    store.start(1, { actors: [ids[i % 2]!], muted: [], player: null }, { pinned: i % 3 === 0, title: `往事${i}` })
  db.exec('UPDATE chats SET updated_at=123; UPDATE characters SET updated_at=123')
  async function collect(path: string) {
    const all: string[] = []
    let url = path
    do {
      const r = await call(url)
      assert.equal(r.status, 200)
      const page = (await r.json()) as { id: string }[]
      assert.ok(page.length <= 2)
      all.push(...page.map((x) => String(x.id)))
      const after = r.headers.get('X-NoBot-Next')
      url = after ? `${path}&after=${after}` : ''
      assert.ok(all.length <= 10)
    } while (url)
    return all
  }
  assert.deepEqual(await collect('/characters?limit=2'), ids.slice().sort())
  assert.deepEqual(await collect('/characters?limit=2&q=港&tag=夜&archived=false'), [ids[1], ids[3]].sort())
  const root = '/worlds/1/chats'
  const chats = store.timeline.list(1)
  assert.deepEqual(
    await collect(`${root}?limit=2`),
    chats.map((c) => String(c.id)),
  )
  assert.deepEqual(
    await collect(`${root}?limit=2&character=${ids[0]}&q=往`),
    chats.filter((c) => c.actors[0]?.id === ids[0]).map((c) => String(c.id)),
  )
  assert.equal((await call(`${root}?limit=101`)).status, 400)
  assert.equal((await call(`${root}?limit=3&after=${remote.id}`)).status, 400)
  const changed = store.characters.update(ids[0]!, { tags: ['改'], description: '改写' })
  assert.equal(store.characters.catalog({ tag: '改' })[0]?.preview, changed.description)
})

test('Resuming loads one page and participant summaries before fetching full cards on demand', async (t) => {
  const { store, call } = setup(t)
  assert.equal(((await (await call('/resume')).json()) as { chat: unknown }).chat, null)
  const person = store.characters.create({
    name: '甲',
    avatar: 'a',
    description: '长篇的角色设定',
    extensions: { book: '秘密世界书' },
  })
  const world = store.worlds.create('海港')
  store.cast.add(world.id, person.id)
  store.cast.update(world.id, person.id, { name: '乙', avatar: 'b' })
  const initial = store.start(world.id, { actors: [person.id], player: null, muted: [] }, {}, '开场白')
  const id = store.participants.list(initial)[0]!.id
  const current = store.changeParticipant(initial, world.id, {
    type: 'edit',
    participantId: id,
    patch: { name: '丙', avatar: null },
  })
  store.activate(world.id, current.id)
  const root = `/worlds/${world.id}/chats/${current.id}`
  const raw = await (await call('/resume')).text()
  assert.doesNotMatch(raw, /秘密世界书|长篇的角色设定/)
  const brief = JSON.parse(raw).chat
  assert.deepEqual(brief.members[0].data, { name: '丙', avatar: null })
  assert.equal(brief.messages[0].content, '开场白')
  assert.deepEqual(await (await call(root)).json(), brief)
  const details = await (await call(`${root}/members/${id}`)).json()
  assert.match(JSON.stringify(details), /秘密世界书/)
  assert.deepEqual(details, store.participants.get(current, id))
  store.newChat(world.id)
  assert.deepEqual(await (await call('/resume')).json(), { worldId: world.id, chat: null })
})

test('Persona bindings respect worlds, direct chats, explicit choices, and existing group identities', async (t) => {
  const { store, call } = setup(t)
  const first = store.characters.create({ name: '我' })
  const second = store.characters.create({ name: '船长' })
  const actor = store.characters.create({ name: '守卫', greeting: '你好，{{user}}' })
  const world = store.worlds.create('异乡')
  store.cast.add(world.id, actor.id)
  store.preferences.update({ defaultPersona: first.id })
  const route = `/worlds/1/cast/${actor.id}/persona`
  const bind = await call(route, 'PUT', { revision: 0, player: second.id })
  assert.equal(bind.status, 200)
  assert.deepEqual(await (await call(route)).json(), { revision: 1, player: second.id, candidates: [] })
  assert.equal((await call(route, 'PUT', { revision: 0, player: null })).status, 409)
  const auto = { actors: [actor.id], muted: [] }
  const player = (c: ChatCursor) => store.participants.list(c).find((p) => p.controller === 'human')?.characterId
  const r = await call('/worlds/1/chats', 'POST', { roster: auto, options: {}, greeting: 0 })
  assert.equal(r.status, 201)
  const saved = (await r.json()) as ChatCursor
  assert.equal(player(saved), second.id)
  assert.equal(store.history(saved)[0]?.content, '你好，船长')
  assert.equal(player(store.start(1, { ...auto, player: null })), undefined)
  assert.equal(player(store.start(1, { ...auto, player: first.id })), first.id)
  assert.equal(player(store.start(1, { ...auto, actors: [actor.id, second.id] })), first.id)
  assert.equal(player(store.start(world.id, auto)), undefined)
  assert.throws(() => store.personas.bind(world.id, actor.id, second.id, 0))
  assert.throws(() => store.personas.bind(1, actor.id, actor.id, 1))
  store.cast.add(world.id, first.id)
  assert.equal(player(store.start(world.id, auto)), first.id)
  store.characters.setArchived(second.id, true)
  assert.equal(player(saved), second.id)
  assert.equal(player(store.start(1, auto)), first.id)
  assert.equal(store.personas.get(1, actor.id).player, null)
})

test('Branch range queries match parent traversal across interleaved chats, switches, and truncation', (t) => {
  const { db, store } = setup(t)
  let seed = 3
  const pick = (length: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return Math.floor((seed / 4294967296) * length)
  }
  let seq = 0
  const ask = (c?: ChatCursor) => store.saveRound(c, message(`问${++seq}`), [{ steps: [localReply(`答${seq}`)] }], 1)
  const chats = [ask(), ask(), ask()]
  for (let i = 0; i < 180; i++) {
    const k = pick(chats.length)
    let c = chats[k]!
    const path = store.history(c)
    const replies = path.filter((m) => m.role === 'assistant')
    const id = Number(replies[pick(replies.length)]?.id)
    const operation = pick(6)
    if (replies.length > 1 && operation === 0) c = store.truncate(c, Number(replies.at(-1)!.id))
    else if (replies.length && operation === 1)
      c = store.saveRound(
        c,
        undefined,
        [{ steps: [localReply(`备选${++seq}`)] }],
        1,
        undefined,
        store.questionFor(c, id),
      )
    else if (replies.length && operation === 2) c = store.switchTo(c, id, false).cursor
    else c = ask(c)
    if (c.leaf && i % 3 === 0) c = store.play.saveSummary(c, `片段${c.leaf}`)
    chats[k] = c
    const expected = store.history(c)
    assert.deepEqual(
      Array.from(store.timeline.visible(c), (m) => m.text),
      expected.map((m) => m.content),
    )
    assert.deepEqual(
      store.timeline.search(c, '', false).map((m) => m.id),
      expected
        .map((m) => Number(m.id))
        .reverse()
        .slice(0, 100),
    )
    const summary = store.play.summary(c)
    if (summary) assert.ok(expected.some((message) => message.id === summary.messageId))
    const leaves = db
      .prepare(`SELECT id FROM messages m WHERE chat_id=? AND role='assistant'
      AND (m.id=? OR NOT EXISTS(SELECT 1 FROM messages sub WHERE sub.parent_id=m.id)) ORDER BY id`)
      .all(c.id, c.leaf)
    assert.deepEqual(
      store.branches(c).map((b) => b.id),
      leaves.map((b) => b.id),
    )
  }
  for (const c of chats) store.remove(c)
  assert.equal(db.prepare('SELECT count(*) n FROM story_segments').get()?.n, 0)
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
})

test('Reply alternatives preserve continuations and reject stale pagination cursors', async (t) => {
  const { store, call } = setup(t)
  const chat = store.saveRound(undefined, message('去哪里？'), [{ steps: [localReply('海边')] }], 1)
  const old = store.saveRound(chat, message('如何去？'), [{ steps: [localReply('坐船')] }], 1)
  const next = store.saveRound(
    old,
    undefined,
    [{ steps: [localReply('山里')] }],
    1,
    undefined,
    store.questionFor(old, chat.leaf!),
  )
  const root = `/worlds/1/chats/${chat.id}`
  const response = await call(`${root}/messages/${next.leaf}/alternatives`)
  assert.deepEqual(
    ((await response.json()) as { preview: string; hasContinuation: boolean }[]).map((m) => [
      m.preview,
      m.hasContinuation,
    ]),
    [
      ['海边', true],
      ['山里', false],
    ],
  )
  assert.throws(() => store.timeline.page(next, old.leaf!), { code: 'MESSAGE_NOT_FOUND' })
  assert.equal(store.switchTo(next, old.leaf!, false).cursor.leaf, old.leaf)
  assert.equal(store.timeline.page(old).at(-1)?.content, '坐船')
  const town = store.worlds.create('镇')
  const w = store.start(town.id, { actors: [], muted: [], player: null })
  assert.throws(() => store.alternatives(w, chat.leaf!), { code: 'BRANCHING_DISABLED' })
})

test('HTTP previews use visible messages and allow separate access to tool records', async (t) => {
  const { db, store, call } = setup(t)
  const first = store.saveRound(undefined, message('第一问'), [{ steps: [localReply('原文')] }], 1)
  let calls = 0
  db.function('on_read', (raw) => {
    calls++
    return raw
  })
  db.exec(
    'CREATE TEMP VIEW reply_steps AS SELECT message_id, on_read(transcript) AS transcript,info FROM main.reply_steps',
  )
  store.preferences.update({ model: 'compatible/demo' })
  const view = await call(`/worlds/1/chats/${first.id}/prompt-preview`, 'POST', {
    revision: first.revision,
    operation: { type: 'ask', text: '继续' },
  })
  assert.equal(view.status, 200)
  assert.match(await view.text(), /原文/)
  assert.equal(calls, 0)
  assert.equal(store.transcript(first).length, 2)
  assert.equal(calls, 1)
})

test('Lists default to one page of summaries and world details omit duplicate chat lists', async (t) => {
  const { store, call } = setup(t)
  for (let i = 0; i < 41; i++) {
    const actor = store.characters.create({ name: `人物${i}` })
    store.start(1, { actors: [actor.id], muted: [], player: null })
  }
  for (const path of ['/characters', '/worlds/1/chats']) {
    const response = await call(path)
    const page = (await response.json()) as { id: string | number }[]
    assert.equal(page.length, 40)
    const after = response.headers.get('X-NoBot-Next')
    assert.equal(after, String(page.at(-1)!.id))
    const rest = await call(`${path}?after=${after}`)
    assert.equal(((await rest.json()) as unknown[]).length, 1)
    assert.equal(rest.headers.get('X-NoBot-Next'), null)
  }
  const world = (await (await call('/worlds/1')).json()) as Record<string, unknown>
  assert.ok(!('chats' in world))
  assert.equal(world.selectedChatId, store.selectedChatId(1))
})
