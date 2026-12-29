import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fauxAssistantMessage as say } from '@earendil-works/pi-ai'
import { expandTemplate } from '../src/macros/engine.ts'
import { readHistory } from '../src/play/exchange.ts'
import { ChatSession } from '../src/runtime/session.ts'
import { createWorkspace } from '../src/server/workspace.ts'
import { model, setup } from './hook-fixture.ts'

test('Swipe ranks and history counts use the selected visible path across regex, messages and presets', (t) => {
  const { store, a } = setup(t)
  const history = readHistory(
    [
      ...Array.from({ length: 8 }, (_, i) => ({
        is_user: i % 2 === 0,
        name: i % 2 === 0 ? 'User' : 'A',
        mes: `line ${i}`,
      })),
      { is_user: true, name: 'User', mes: 'last' },
      { is_user: false, name: 'A', mes: 'two', swipes: ['one', 'two', 'three'], swipe_id: 1 },
    ]
      .map((line) => JSON.stringify(line))
      .join('\n'),
  )
  store.preferences.update({ historyLimit: 4 })
  const { preset } = store.prompts.get('tavern')
  const variables = '{{currentSwipeId}}/{{lastSwipeId}}:{{lastMessageId}}:{{allChatRange}}:{{lastGenerationType}}'
  preset.prompts.find((p) => p.identifier === 'main')!.content = variables
  const id = store.prompts.create(preset).id
  const chat = store.start(1, { actors: [a.id], muted: [] }, { promptPreset: id }, undefined, history)
  const macros = store.macros(chat)
  assert.equal(macros.message(variables, 'user'), '2/3:9:0-9:')
  assert.equal(macros.regex(variables), '2/3:9:0-9:')
  const session = new ChatSession(store, chat)
  const ask = session.preview(model, { type: 'ask', text: 'more' })
  assert.match(JSON.stringify(ask.messages), /2\/3:10:0-10:normal/)
  const retry = session.preview(model, { type: 'retry', id: chat.leaf!, mode: 'regenerate' })
  assert.match(JSON.stringify(retry.messages), /2\/3:8:0-8:regenerate/)
  const other = store.switchTo(chat, store.alternatives(chat, chat.leaf!)[0]!.id).cursor
  assert.equal(store.macros(other).message(variables, 'user'), '1/3:9:0-9:')
  const withNote = store.play.append(other, { kind: 'comment', text: 'hidden' }).cursor
  assert.equal(store.macros(withNote).message('{{lastMessageId}}/{{lastMessage}}', 'user'), '9/one')
  assert.equal(
    store
      .macros(withNote, { history: () => [{ role: 'user', text: 'one' }], useWindowRange: true })
      .message('{{lastMessageId}}', 'user'),
    '0',
  )
})

test('Hidden rows retain macro and SDK floors across actor switches, comments and branch changes', async (t) => {
  const { store, a, mock } = setup(t)
  const first = store.start(1, { actors: [a.id], muted: [] }, {}, 'A')
  const note = store.play.append(first, { kind: 'comment', text: 'private' }).cursor
  const second = store.play.append(note, { kind: 'player', text: 'B' }).cursor
  const third = store.play.append(second, { kind: 'narrator', text: 'C' }).cursor
  const hidden = store.play.visibility(third, second.leaf!, true)
  const vars = '{{lastMessageId}}/{{allChatRange}}/{{firstDisplayedMessageId}}/{{lastMessage}}'
  const macros = store.macros(hidden, { browser: { isMobile: false, firstDisplayed: third.leaf! } })
  assert.equal(macros.message(vars, 'user'), '2/0-2/2/C')
  assert.equal(macros.regex('{{lastMessageId}}/{{allChatRange}}'), '2/0-2')
  const rows = store.timeline.pluginHistory(hidden, 256)
  assert.deepEqual(
    rows.messages.map((row) => [row.text, row.index]),
    [
      ['A', 0],
      ['C', 2],
    ],
  )
  assert.equal(rows.total, 3)
  assert.equal(rows.start, 0)
  const last = store.play.visibility(hidden, { start: 2, end: 2 }, true)
  assert.deepEqual(
    store.timeline.page(last).map((m) => m.excluded),
    [false, true, true, true],
  )
  assert.equal(store.macros(last).message('{{lastMessageId}}/{{lastMessage}}', 'user'), '2/A')
  const back = store.play.visibility(last, { start: 0, end: 2 }, false)
  assert.deepEqual(
    store.timeline.page(back).map((m) => m.excluded),
    [false, true, false, false],
  )
  const other = store.switchTo(back, first.leaf!, false).cursor
  assert.equal(store.macros(other).message('{{lastMessageId}}/{{allChatRange}}', 'user'), '0/0-0')
  const head = store.play.visibility(other, first.leaf!, true)
  const session = new ChatSession(store, head)
  mock.setResponses([say('Reply')])
  await session.ask(model, 'Question')
  const cursor = session.currentChat!
  assert.equal(store.macros(cursor).message('{{firstIncludedMessageId}}', 'user'), '1')
  const view = session.preview(model, { type: 'ask', text: 'Next' })
  assert.equal(view.coverage?.total, 2)
})

test('Saved receipts report the most recent generation in the active branch', async (t) => {
  const { store, a, mock } = setup(t)
  const session = new ChatSession(store, store.start(1, { actors: [a.id], muted: [] }))
  mock.setResponses([say('First'), say('Alternative')])
  await session.ask(model, 'Test')
  const prior = session.currentChat!
  await session.retry(model, prior.leaf!, 'swipe')
  const read = '{{lastGenerationType}}:{{firstIncludedMessageId}}'
  assert.equal(store.macros(session.currentChat!).message(read, 'user'), 'swipe:0')
  const returned = store.switchTo(session.currentChat!, prior.leaf!).cursor
  assert.equal(store.macros(returned).message(read, 'user'), 'normal:0')
})

test('Manual macro preview does not invoke plugin callbacks, submit prompts or mutate variables', async (t) => {
  const { store, a, b, mock } = setup(t)
  const service = createWorkspace(store)
  let count = 0
  store.hooks.registerMacro('demo.spy', () => {
    count++
    return 'spoiler'
  })
  const chat = store.start(1, { actors: [a.id], muted: [], player: b.id }, {}, 'Hello')
  const call = async (target?: string) =>
    service.app.request(`http://localhost/api/worlds/1/chats/${chat.id}/macro-preview`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-nobot': '1' },
      body: JSON.stringify({
        revision: chat.revision,
        target,
        text: '{{user}}/{{char}}/{{description}}/{{lastMessage}}:{{demo.spy}}:{{setvar::x::1}}',
      }),
    })
  const result = await call()
  assert.equal(result.status, 200)
  assert.deepEqual(await result.json(), {
    text: 'B/A/secret-a/Hello:{{demo.spy}}:{{setvar::x::1}}',
    unsupported: ['demo.spy', 'setvar'],
  })
  assert.equal((await call(b.id)).status, 400)
  assert.equal(mock.state.callCount, 0)
  assert.equal(count, 0)
  assert.deepEqual(store.variables.read(chat).entries, [])
  await service.close()
})

test('Text, condition and time utilities remain literal, bounded and lazy', () => {
  const render = (pattern: string) =>
    expandTemplate(pattern, { name: 'A$1{{X}}' }, undefined, undefined, {
      now: new Date(2024, 2, 1, 0, 5, 3, 154).getTime(),
      resolve: () => assert.fail('Unselected expression executed'),
    })
  assert.equal(render('{{if::true::{{lower::ABC}}{{else}}{{never}}}}'), 'abc')
  assert.equal(render('{{if {{and::true::{{eq::A::A}}}}}}{{upper::day}}{{/if}}'), 'DAY')
  assert.equal(render('{{or::true::{{never}}}}/{{and::false::{{never}}}}'), 'true/false')
  assert.equal(render('{{contains::{{name}}::$1}}:{{length::a😀}}:{{not::off}}'), 'true:2:true')
  assert.equal(render('{{datetimeformat::Q Qo Do DDD DDDD S SS SSS E}}'), '1 1st 1st 61 061 1 15 154 5')
  assert.equal(expandTemplate('{{time::UTC+05:30}}', {}, undefined, undefined, { now: 0 }), '05:30')
  assert.equal(
    expandTemplate('{{idleDuration}}', {}, undefined, undefined, {
      history: [
        { role: 'user', text: 'before', timestamp: 0 },
        { role: 'user', text: 'now', timestamp: 60000 },
      ],
      pendingMessages: 1,
      now: 60000,
    }),
    '1 minute',
  )
})

test('Nested conditional shorthand and timestamps match the reference locale and stay lazy', () => {
  const options = { now: new Date(2026, 11, 26, 21, 39, 55).getTime(), locale: 'en' as const }
  assert.equal(
    expandTemplate('{{time}} {{datetimeformat::L LT LTS}}', {}, undefined, undefined, options),
    '9:39 PM 12/26/2026 9:39 PM 9:39:55 PM',
  )
  assert.equal(
    expandTemplate('{{time_UTC+8}} {{time::UTC+8}}', {}, undefined, undefined, { ...options, now: 0 }),
    '8:00 AM 8:00 AM',
  )
  assert.equal(expandTemplate('{{if::true::{{if::false::N{{else}}Y}}}}', {}), 'Y')
  assert.equal(expandTemplate('{{if::false::Y::N}}', {}), '{{if::false::Y::N}}')
  assert.equal(expandTemplate('before\n{{trim::unused}}\nafter', {}), 'beforeafter')
  assert.equal(
    expandTemplate('{{if false}}{{if true}}A{{else}}B{{/if}}{{else}}{{if false}}C{{else}}D{{/if}}{{/if}}', {}),
    'D',
  )
  assert.equal(
    expandTemplate('{{if {{.score >= 5}}}}Y{{else}}N{{/if}}', {}, undefined, undefined, {
      variables: { resolve: (name) => (name === 'getvar' ? '3' : undefined) },
    }),
    'N',
  )
})

test('The same read-only template crosses card fields, user input, context regex, lore and reply rendering', async (t) => {
  const { store, a, b, mock } = setup(t)
  const template = '{{char}}-{{user}}-{{.score}}-{{if {{.score >= 5}}}}high{{else}}low{{/if}}'
  store.characters.update(a.id, {
    description: `Card: ${template}`,
    characterBook: { entries: [{ keys: ['river'], content: `Lore: ${template}` }] },
  })
  const { preset } = store.prompts.get('tavern')
  preset.prompts.find((p) => p.identifier === 'main')!.content = `Main: ${template}`
  const cursor = store.start(
    1,
    { actors: [a.id], player: b.id, muted: [] },
    { promptPreset: store.prompts.create(preset).id },
  )
  const chat = store.variables.update(cursor, { name: 'score', value: '7', characterId: null })
  store.regex.change(chat, 0, undefined, {
    scope: 'context',
    role: 'user',
    name: 'Date',
    pattern: 'tag',
    flags: 'g',
    replacement: `Regex: ${template}`,
    priority: 1,
    enabled: true,
  })
  const session = new ChatSession(store, chat)
  const ask = `river tag Player: ${template}`
  const preview = session.preview(model, { type: 'ask', text: ask })
  function check(body: string) {
    for (const value of ['Card', 'Main', 'Regex', 'Lore', 'Player'])
      assert.ok(body.includes(`${value}: A-B-7-high`), `${value} was not expanded`)
  }
  check(JSON.stringify(preview.messages))
  mock.setResponses([
    (context) => {
      check(JSON.stringify(context.messages))
      return say(`Answer: ${template}`)
    },
  ])
  await session.ask(model, ask)
  const answer = store.timeline.page(session.currentChat!).at(-1)!
  assert.equal(answer.displayContent, 'Answer: A-B-7-high')
  assert.equal(answer.content, `Answer: ${template}`)
})

test('Browser state is validated on this path, counted on demand and shared by previews and live requests', async (t) => {
  const { store, a, mock, db } = setup(t)
  const service = createWorkspace(store)
  const src = '{{isMobile}}/{{firstDisplayedMessageId}}'
  const { preset } = store.prompts.get('tavern')
  preset.prompts.find((p) => p.identifier === 'main')!.content = src
  const chat = store.start(
    1,
    { actors: [a.id], muted: [] },
    { promptPreset: store.prompts.create(preset).id },
    undefined,
    readHistory(
      Array.from({ length: 64 }, (_, i) => JSON.stringify({ name: 'A', is_user: false, mes: String(i) })).join('\n'),
    ),
  )
  const firstDisplayed = store.timeline.page(chat)[0]!.id
  const other = store.start(1, { actors: [a.id], muted: [] }, {}, 'Different')
  const browser = { firstDisplayed, isMobile: true }
  const raw = store.macros(chat)
  const unknown = new Set<string>()
  assert.equal(raw.message(src, 'user', undefined, unknown), src)
  assert.equal(unknown.size, 2)
  assert.equal(
    store.macros(chat, { browser, useWindowRange: true }).message(src, 'user'),
    'true/{{firstDisplayedMessageId}}',
  )
  assert.equal(
    store.macros(chat, { browser: { ...browser, firstDisplayed: other.leaf! } }).message(src, 'user'),
    'true/{{firstDisplayedMessageId}}',
  )
  let checks = 0
  const prepare = db.prepare.bind(db)
  t.mock.method(db, 'prepare', (sql: string) => {
    if (sql.includes('HAVING max(m.id)=$first')) checks++
    return prepare(sql)
  })
  const local = store.macros(chat, { browser })
  assert.equal(local.message('{{user}} {{isMobile}}', 'user'), 'User true')
  assert.equal(checks, 0)
  assert.equal(local.message(src, 'user'), 'true/4')
  assert.equal(local.message(src, 'user'), 'true/4')
  assert.equal(checks, 1)
  const post = async (path: string, body: object) => {
    const response = await service.app.request(`http://localhost/api/worlds/1/chats/${chat.id}/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-nobot': '1' },
      body: JSON.stringify({ revision: chat.revision, browser, ...body }),
    })
    assert.ok(response.ok)
    return response.json()
  }
  assert.deepEqual(await post('macro-preview', { text: src }), { text: 'true/4', unsupported: [] })
  const operation = { type: 'ask', text: 'Hello' }
  assert.match(JSON.stringify(await post('prompt-preview', { operation })), /true\/4/)
  let payload = ''
  mock.setResponses([
    (context) => {
      payload = JSON.stringify(context.messages)
      return say(src)
    },
  ])
  const state = await post('runs', { operation })
  await Promise.all(service.jobs.pendingRuns())
  assert.ok(state && typeof state === 'object')
  assert.equal('browser' in state, false)
  assert.match(payload, /true\/4/)
  await service.close()
})
