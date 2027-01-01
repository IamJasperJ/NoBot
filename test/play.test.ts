import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { type TestContext, test } from 'node:test'
import { contentText, fauxToolCall, fauxAssistantMessage as say } from '@earendil-works/pi-ai'
import { commandRun, operation, progress } from '../shared/generation.ts'
import { exportCard, parseCard } from '../src/characters/cards.ts'
import { type ChatCursor, ChatStore } from '../src/chats/store.ts'
import { ChatSession } from '../src/runtime/session.ts'
import { createWorkspace } from '../src/server/workspace.ts'
import { modelFixture } from './model-fixture.ts'
import { installFixture } from './tool-fixture.ts'

const installModel = modelFixture([{ id: 'play' }])

const model = 'deepseek/play'
function setup(t: TestContext) {
  const db = new DatabaseSync(':memory:')
  const store = new ChatStore(db)
  const api = createWorkspace(store)
  const mock = installModel(t)
  store.preferences.update({ model })
  t.after(() => api.close())
  const a = store.characters.create({
    name: 'Alice',
    description: '守门人的秘密',
    talkativeness: 0,
    greeting: '晚上好',
  })
  const b = store.characters.create({ name: '小白', description: '画家的秘密', talkativeness: 0 })
  const me = store.characters.create({ name: '云', description: '旅行者' })
  const roster = { player: me.id, actors: [a.id, b.id], muted: [] }
  const root = store.start(1, roster, {}, null)
  const current = () => store.cursor(root.id, 1)
  async function call(tail: string, method = 'GET', body?: unknown, c = root) {
    return api.app.request(`http://localhost/api/worlds/${c.worldId}/chats/${c.id}${tail}`, {
      method,
      headers: { 'content-type': 'application/json', 'x-nobot': '1' },
      body: body ? JSON.stringify(body) : undefined,
    })
  }
  async function command(command: string, status = 201) {
    const res = await call('/commands', 'POST', { revision: current().revision, command })
    const data = await res.json()
    assert.equal(res.status, status, `POST /commands returned HTTP ${res.status}. Expected HTTP ${status}.`)
    return data
  }
  async function generate(value: unknown) {
    const { chatId, worldId, revision, operation } = commandRun.parse(value)
    assert.equal(chatId, root.id)
    assert.equal(worldId, root.worldId)
    assert.equal(api.jobs.current(current()), undefined)
    const response = await call('/runs', 'POST', { revision, operation })
    assert.equal(response.status, 202)
    const job = progress.parse(await response.json())
    const active = api.jobs.find(current(), job.id)!
    await active.finished
    return progress.parse(active.state)
  }
  const run = async (text: string) => generate(await command(text, 200))
  return { a, b, me, root, current, store, db, call, command, generate, run, mock, api, roster }
}

test('Offline dialogue and narration keep comments out of prompts and exports', async (t) => {
  const { store, current, command, call, mock } = setup(t)
  await command('/send 进门')
  await command('/sys 风把门推开了。')
  await command('/sendas name="Alice" 请进。')
  await command('/comment 暗线：雾港')
  const comment = current().leaf!
  await command(`/unhide id=${comment}`, 400)
  await command('/sendas name=陌生人 你好', 400)
  await command('/unknown', 400)
  assert.equal(mock.state.callCount, 0)
  const rows = store.timeline.page(current())
  assert.deepEqual(
    rows.map((m) => m.kind),
    ['player', 'narrator', 'character', 'comment'],
  )
  assert.equal(rows[0]?.speakerName, '云')
  assert.equal(rows[3]?.excluded, true)
  const text = JSON.stringify(new ChatSession(store, current()).preview(model, { type: 'follow' }))
  assert.match(text, /风把门推开/)
  assert.match(text, /请进/)
  assert.doesNotMatch(text, /雾港/)
  assert.doesNotMatch(await (await call('/export')).text(), /雾港/)
})

test('Hidden messages stay out of lore scans and summary requests', async (t) => {
  const { store, current, mock, command, call } = setup(t)
  await command('/send 我看到了暗门')
  const id = current().leaf!
  await command('/sendas name=Alice 继续吧')
  store.lore.add(1, [{ keys: ['暗门'], content: '藏在架子后的地图', scanDepth: 3 }], current())
  await command('/send 晚安')
  const show = () => JSON.stringify(new ChatSession(store, current()).preview(model, { type: 'follow' }).messages)
  assert.match(show(), /藏在架子后的地图/)
  const before = current().revision
  await command(`/hide id=${id}`, 200)
  assert.equal((await call(`/messages/${id}`, 'PATCH', { revision: before, excluded: false })).status, 409)
  assert.doesNotMatch(show(), /暗门|藏在架子后的地图/)
  mock.setResponses([
    (ctx) => {
      assert.doesNotMatch(JSON.stringify(ctx.messages), /暗门|藏在架子后的地图/)
      return say('互道晚安。')
    },
  ])
  await new ChatSession(store, current()).summarize(model)
  await command(`/unhide id=${id}`, 200)
  assert.match(show(), /藏在架子后的地图/)
})

test('Continuations preserve message IDs and tools and reject replies with descendants', async (t) => {
  const { current, store, mock, run } = setup(t)
  const session = new ChatSession(store, current())
  installFixture(session)
  mock.setResponses([
    say(fauxToolCall('fixture', {}), { stopReason: 'toolUse' }),
    say('屋外的雨'),
    (ctx) => {
      const messages = JSON.stringify(ctx.messages)
      assert.match(messages, /Continue your last message without repeating its original content/)
      assert.match(messages, /Alice/)
      return say('忽然停了。')
    },
    say(''),
    say('下一句'),
  ])
  await session.ask(model, '然后呢')
  const saved = current()
  const result = await run('/continue')
  assert.equal(result.phase, 'completed', 'The continuation did not complete.')
  assert.equal(result.saved, true)
  assert.equal(result.drafts[0]?.name, 'Alice')
  assert.equal(current().leaf, saved.leaf)
  const rows = store.timeline.page(current())
  assert.equal(rows.length, 2)
  assert.equal(rows[1]!.content, '屋外的雨忽然停了。')
  assert.deepEqual(rows[1]!.info?.tools, ['fixture'])
  assert.deepEqual(
    store.transcript(current()).map((m) => m.role),
    ['user', 'assistant', 'toolResult', 'assistant'],
  )
  const before = current()
  assert.equal((await run('/continue')).phase, 'failed')
  assert.deepEqual(current(), before)
  await new ChatSession(store, current()).follow(model)
  store.switchTo(current(), saved.leaf!, false)
  assert.throws(() => new ChatSession(store, current()).preview(model, { type: 'continue' }), {
    code: 'INVALID_CONTINUATION',
  })
})

test('Drafts require acceptance, summaries follow branches, and comments do not consume history slots', async (t) => {
  const { store, mock, run, current, call, command } = setup(t)
  await command('/send 今天见到了谁？')
  await command('/sendas name=Alice 小白。')
  for (let i = 0; i < 6; i++) await command('/comment 绝密')
  const before = current()
  const session = new ChatSession(store, before, 4)
  const preview = session.preview(model, { type: 'impersonate', hint: '想问画展' })
  assert.deepEqual(preview.tools, [])
  assert.match(JSON.stringify(preview.messages), /旅行者.*今天见到了谁.*想问画展/s)
  assert.doesNotMatch(JSON.stringify(preview.messages), /绝密|画家的秘密|守门人的秘密/)
  const baseline = JSON.stringify(session.agent.state.messages)
  mock.setResponses([
    (ctx) => {
      assert.ok(!ctx.messages.some((m) => m.role === 'system' && m.toolsAdded?.length))
      return say('想去看画展吗？')
    },
    say('我明白了。'),
    say('两人讨论了小白。'),
  ])
  assert.equal(contentText((await session.impersonate(model)).content), '想去看画展吗？')
  assert.equal(JSON.stringify(session.agent.state.messages), baseline)
  assert.equal(session.agent.state.tools.length, 0)
  const draft = await run('/impersonate 简短一点')
  assert.equal(draft.phase, 'completed', 'The player draft did not complete.')
  assert.equal(draft.saved, false)
  assert.equal(draft.drafts[0]?.name, '云')
  const summary = await run('/summarize')
  assert.equal(summary.saved, false)
  assert.equal(summary.phase, 'completed')
  assert.deepEqual(current(), before)
  assert.equal(store.play.summary(before), null)
  assert.equal(
    (await call('/summary', 'PUT', { revision: before.revision, text: summary.drafts[0]!.text })).status,
    200,
  )
  assert.match(
    JSON.stringify(new ChatSession(store, current()).preview(model, { type: 'ask', text: '继续' })),
    /两人讨论了小白/,
  )
  const active = current()
  const first = store.timeline.page(active)[1]!.id
  store.switchTo(active, first, false)
  assert.equal(store.play.summary(current()), null)
  store.switchTo(current(), active.leaf!, false)
  assert.equal(store.play.summary(current())?.text, '两人讨论了小白。')
  store.edit(current(), first, '修改了', false)
  assert.partialDeepStrictEqual(store.play.summary(current()), { text: '两人讨论了小白。', needsReview: true })
  assert.doesNotMatch(
    JSON.stringify(new ChatSession(store, current()).preview(model, { type: 'ask', text: '继续' })),
    /两人讨论了小白/,
  )
})

test('Natural mode respects names and talkativeness and pooled previews match actual speakers', async (t) => {
  const { store, current, mock, roster, a, b } = setup(t)
  const card = parseCard({ data: { name: 'Anne', extensions: { talkativeness: 0.25 } } })
  assert.equal(parseCard(exportCard(card)).talkativeness, 0.25)
  assert.throws(() => store.characters.update(a.id, { talkativeness: 1.5 }))
  const chat = store.configure(current(), { mode: 'natural' })
  const session = new ChatSession(store, chat)
  const first = session.participants.find((p) => p.characterId === a.id)!
  const second = session.participants.find((p) => p.characterId === b.id)!
  assert.deepEqual(session.preview(model, { type: 'ask', text: '小白你看到Alice了吗？' }).speakers, [
    first.id,
    second.id,
  ])
  assert.deepEqual(session.preview(model, { type: 'ask', text: '小白，想喝茶吗？' }).speakers, [second.id])
  mock.setResponses([say('我想听 Alice 怎么说。'), say('谢谢。')])
  await session.ask(model, '小白，想喝茶吗？')
  assert.deepEqual(session.preview(model, { type: 'follow' }).speakers, [first.id])
  await session.follow(model)
  const pool = store.configure(current(), { mode: 'pooled' })
  const pooled = new ChatSession(store, pool)
  mock.setResponses([say('第一人'), say('第二人')])
  const preview = pooled.preview(model, { type: 'ask', text: '随便聊聊' })
  await pooled.ask(model, '随便聊聊')
  const firstId = store.timeline.page(current()).at(-1)?.speakerId
  assert.equal(firstId, preview.speakers[0])
  await new ChatSession(store, current()).follow(model)
  assert.notEqual(store.timeline.page(current()).at(-1)?.speakerId, firstId)
  const muted = store.configure(current(), { mode: 'natural' }, { ...roster, muted: [a.id] })
  assert.deepEqual(new ChatSession(store, muted).preview(model, { type: 'ask', text: 'Alice' }).speakers, [second.id])
  assert.deepEqual(new ChatSession(store, muted).preview(model, { type: 'ask', text: '@Alice' }).speakers, [first.id])
})

test('Automatic conversations commit one speaker at a time and respect cancellation and mode limits', async (t) => {
  const { store, mock, command, run, api, current } = setup(t)
  await command('/sys 暴雨将至。')
  await command('/auto 9', 400)
  assert.equal(mock.state.callCount, 0)
  mock.setResponses([say('第一句'), say('第二句'), say('第三句'), say('第四句')])
  const auto = await run('/auto 3')
  assert.equal(auto.phase, 'completed', 'The automatic conversation did not complete.')
  assert.equal(auto.completedReplies, 3)
  assert.deepEqual(
    auto.drafts.map((d) => d.name),
    ['Alice', '小白', 'Alice'],
  )
  assert.equal(store.timeline.page(current()).filter((m) => m.role === 'user').length, 0)
  const job = api.jobs.start(current(), { type: 'auto', count: 3 })
  job.subscribe((e) => {
    if (e.type === 'snapshot' && e.value.completedReplies === 1) job.stop()
  })
  await job.finished
  assert.equal(job.state.phase, 'cancelled')
  assert.equal(job.state.completedReplies, 1)
  assert.equal(mock.state.callCount, 4)
  assert.equal(store.timeline.page(current()).at(-1)?.content, '第四句')
  store.configure(current(), { mode: 'manual' })
  assert.equal((await run('/auto 1')).phase, 'failed')
  assert.equal(mock.state.callCount, 4)
  assert.equal(operation.safeParse({ type: 'auto', count: 1.5 }).success, false)
})

test('Automatic reply delays are bounded and cancellation during a wait keeps completed replies', {
  timeout: 8000,
}, async (t) => {
  const { api, command, current, store, mock } = setup(t)
  await command('/send 开始')
  for (const delaySeconds of [0, 1.5, 1000]) {
    assert.equal(operation.safeParse({ type: 'auto', count: 2, delaySeconds }).success, false)
  }
  const calls: number[] = []
  mock.setResponses(
    ['first', 'second', 'third'].map((text) => () => {
      calls.push(performance.now())
      return say(text)
    }),
  )
  const run = api.jobs.start(current(), { type: 'auto', count: 2, delaySeconds: 1 })
  await run.finished
  assert.equal(run.state.phase, 'completed')
  assert.equal(run.state.completedReplies, 2)
  assert.ok(calls[1]! - calls[0]! >= 990)
  const waiting = api.jobs.start(current(), { type: 'auto', count: 2, delaySeconds: 999 })
  waiting.subscribe((event) => {
    if (event.type === 'snapshot' && event.value.completedReplies === 1 && event.value.phase === 'writing') {
      setImmediate(() => waiting.stop())
    }
  })
  await waiting.finished
  assert.equal(waiting.state.phase, 'cancelled')
  assert.equal(waiting.state.completedReplies, 1)
  assert.equal(mock.state.callCount, 3)
  assert.equal(store.timeline.page(current()).at(-1)?.content, 'third')
})

test('Checkpoints support edits and restores and reject stale or cross-world requests', async (t) => {
  const { store, current, call, command } = setup(t)
  await command('/send 门开了')
  const origin = current().leaf
  const mark = (await command('/checkpoint 入城')) as { id: string }
  await command('/checkpoint 入城', 409)
  await command('/sendas name=Alice 北门')
  const north = current().leaf!
  const path = `/checkpoints/${mark.id}`
  const before = current()
  assert.equal((await call(`${path}/open`, 'POST', { revision: before.revision })).status, 200)
  assert.equal(current().leaf, origin)
  await command('/sendas name=小白 南门')
  assert.equal(store.branches(current()).length, 2)
  assert.equal((await call(path, 'PUT', { revision: before.revision, name: '过期' })).status, 409)
  assert.equal((await call(path, 'PUT', { revision: current().revision, name: '分歧', messageId: origin })).status, 200)
  assert.equal(store.play.checkpoints(current())[0]?.name, '分歧')
  const other = store.start(1, { actors: [], muted: [] })
  assert.throws(() => store.play.open(other, mark.id))
  const world = store.worlds.create('线性')
  const isolated = store.start(world.id, { actors: [], muted: [] })
  assert.throws(() => store.play.mark(isolated, '测试'), { code: 'BRANCHING_DISABLED' })
  assert.throws(() => store.play.open(isolated, mark.id), { code: 'BRANCHING_DISABLED' })
  assert.equal((await call(path, 'DELETE', { revision: current().revision })).status, 200)
  assert.equal(store.play.checkpoints(current()).length, 0)
  store.switchTo(current(), north, false)
  assert.equal(store.timeline.page(current()).at(-1)?.content, '北门')
})

test('Quick replies execute only the selected command and treat macro input and model output as text', async (t) => {
  const { store, call, current, mock, generate } = setup(t)
  const chat = store.configure(current(), {
    quickReplies: [
      { label: '剧情', text: '/sys {{user}} 带着 {{char}} 来到 {{input}}。' },
      { label: '问', text: '{{input}}' },
    ],
  })
  const quick = (cursor: ChatCursor, label: string, input: string) =>
    call('/commands', 'POST', { revision: cursor.revision, quickReply: label, input })
  assert.equal((await quick(chat, '剧情', '码头')).status, 201)
  assert.equal(store.timeline.page(current())[0]?.content, '云 带着 Alice 来到 码头。')
  assert.equal((await quick(current(), '未知', '不应触发')).status, 400)
  mock.setResponses([say('/auto 8')])
  const res = await quick(current(), '问', '/auto 8 {{char}}')
  assert.equal(res.status, 200)
  const job = await generate(await res.json())
  assert.equal(job.operation.type, 'ask')
  assert.equal(job.phase, 'completed')
  assert.equal(mock.state.callCount, 1)
  assert.deepEqual(
    store.timeline
      .page(current())
      .slice(-2)
      .map((message) => message.content),
    ['/auto 8 {{char}}', '/auto 8'],
  )
})

test('Resolved commands do not start generation or cross chat revisions', async (t) => {
  const { command, current, api, call, mock } = setup(t)
  const intent = commandRun.parse(await command('/ask Hello {{char}}', 200))
  assert.deepEqual(intent.operation, { type: 'ask', text: 'Hello Alice', expanded: true, commandInput: true })
  assert.equal(api.jobs.current(current()), undefined)
  await command('/send Changed')
  assert.equal((await call('/runs', 'POST', { revision: intent.revision, operation: intent.operation })).status, 409)
  assert.equal(mock.state.callCount, 0)
})
test('An explicit ask projects command then player text across speakers, forks and restores without rewriting input', async (t) => {
  const { store, current, command, generate, mock, db } = setup(t)
  const chat = store.configure(current(), { mode: 'all' })
  let revision = 0
  for (const scope of ['display', 'context'] as const) {
    const base = { flags: 'g', enabled: true, scope }
    store.regex.change(chat, revision++, undefined, {
      ...base,
      name: 'Player',
      role: 'user',
      pattern: '(seed|phase)',
      replacement: `$1-${scope}`,
      priority: 1,
    })
    store.regex.change(chat, revision++, undefined, {
      ...base,
      name: 'Command',
      role: 'command',
      pattern: 'seed',
      replacement: 'phase',
      priority: 2,
    })
  }
  await command('/send seed')
  const ask = await command('/ask seed', 200)
  const unregister = store.hooks.registerProgram('script', ({ source }) => [{ type: 'generate', text: source }])
  const program = commandRun.parse(await command('/script seed', 200))
  unregister()
  assert.partialDeepStrictEqual(program.operation, { type: 'ask', text: 'seed', commandInput: true })
  const bodies: string[][] = []
  mock.setResponses(
    ['First', 'Second'].map((value) => (ctx) => {
      bodies.push(ctx.messages.filter((m) => m.role === 'user').map((m) => contentText(m.content)))
      return say(value)
    }),
  )
  assert.equal((await generate(ask)).phase, 'completed')
  assert.equal(bodies.length, 2)
  for (const body of bodies) assert.match(body.join(' '), /seed-context.*phase-context/)
  const source = current()
  const check = async (cursor: ChatCursor) => {
    const players = store.timeline.page(cursor).filter((m) => m.role === 'user')
    assert.deepEqual(
      players.map((m) => m.content),
      ['seed', 'seed'],
    )
    assert.deepEqual(
      players.map((m) => m.displayContent),
      ['seed-display', 'phase-display'],
    )
    for (const mode of ['visible', 'full'] as const) {
      const preview = await new ChatSession(store, cursor, null, mode).previewAsync(model, {
        type: 'ask',
        text: 'seed',
      })
      assert.match(preview.messages.map((m) => m.content).join(' '), /seed-context.*phase-context.*seed-context/)
    }
  }
  await check(source)
  await check(await store.files.fork(source))
  const version = store.saveVersion(source)
  store.remove(source)
  await check(await store.files.restore({ world: 1, version, title: 'Restored' }))
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
})

test('Alternate greetings preserve personas and branches and are limited to the default world', async (t) => {
  const { store, a, call, command, current, roster } = setup(t)
  store.characters.update(a.id, { alternateGreetings: ['欢迎回来，{{user}}。'] })
  const info = (await (await call('/greetings')).json()) as { lines: { text: string }[] }
  assert.deepEqual(
    info.lines.map((l) => l.text),
    ['晚上好', '欢迎回来，云。'],
  )
  const choose = async (index: number) => {
    const r = await call('/greetings', 'POST', { index, revision: current().revision })
    assert.equal(r.status, 200)
    return current().leaf
  }
  const root = await choose(0)
  await command('/send 前一段故事')
  const last = current().leaf!
  await choose(1)
  assert.equal(store.history(current())[0]?.content, '欢迎回来，云。')
  assert.equal(await choose(0), root)
  assert.equal(store.alternatives(current(), root!).length, 2)
  store.switchTo(current(), last, false)
  assert.equal(store.history(current()).at(-1)?.content, '前一段故事')
  const world = store.worlds.create('远方')
  for (const id of [...roster.actors, roster.player]) store.cast.add(world.id, id)
  const isolated = store.start(world.id, roster)
  assert.equal((await call('/greetings', 'POST', { revision: isolated.revision, index: 0 }, isolated)).status, 400)
})

test('Command floors keep hidden rows, omit private comments and never cross a branch', async (t) => {
  const { command, current, store, call } = setup(t)
  await command('/send Start')
  const first = current().leaf!
  await command('/sendas name=Alice Another branch')
  const sibling = current().leaf!
  store.switchTo(current(), first, false)
  await command('/comment private')
  await command('/sendas name=Alice Hello')
  await command('/send Again')
  const visible = () =>
    store.timeline
      .page(current())
      .filter((m) => !m.excluded)
      .map((m) => m.content)
  const before = current().revision
  await command('/hide name="{{user}}" 0-2', 200)
  assert.equal(current().revision, before + 1)
  assert.deepEqual(visible(), ['Hello'])
  assert.equal((await call('/commands', 'POST', { revision: before, command: '/unhide 0-2' })).status, 409)
  for (const cmd of [
    '/unhide 2-1',
    '/hide 0-3',
    '/unhide id=1 2',
    '/hide name=Alice name=云 0-2',
    '/hide 1 | /send Oops',
    '/send Test | /unknown',
    '/hide nope',
    `/hide id=${sibling}`,
  ]) {
    await command(cmd, 400)
  }
  assert.equal(current().revision, before + 1)
  assert.deepEqual(visible(), ['Hello'])
  await command('/unhide 0-2', 200)
  assert.deepEqual(visible(), ['Start', 'Hello', 'Again'])
  await command('/hide 1-2', 200)
  assert.deepEqual(visible(), ['Start'])
  await command('/unhide 1-2', 200)
  await command('/hide', 200)
  await command('/hide 0', 200)
  assert.deepEqual(visible(), ['Hello'])
  await command('/unhide', 200)
  assert.deepEqual(visible(), ['Hello', 'Again'])
  await command(`/unhide id=${first}`, 200)
  assert.deepEqual(visible(), ['Start', 'Hello', 'Again'])
})

test('Only literal arguments select a speaker or a command', async (t) => {
  const { command, current, store } = setup(t)
  const actor = store.participants.summary(current()).find((p) => p.data.name === '小白')!
  const ask = commandRun.parse(await command('/ask name="小白" Hello {{char}}', 200))
  assert.deepEqual(ask.operation, {
    type: 'ask',
    target: actor.id,
    text: 'Hello 小白',
    expanded: true,
    commandInput: true,
  })
  for (const target of ['name=小白', '1', '"小白"']) {
    const follow = commandRun.parse(await command(`/trigger ${target}`, 200))
    assert.deepEqual(follow.operation, { type: 'follow', target: actor.id })
  }
  const follow = commandRun.parse(await command('/ask name=小白', 200))
  assert.deepEqual(follow.operation, { type: 'follow', target: actor.id })
  await command('/setvar key=score 3', 200)
  assert.equal(store.variables.values(current(), null).score, '3')
  await command('/trigger 2', 400)
  await command('/ask name=Nobody Hello', 400)
  await command('/sendas name=小白 {{char}} speaks')
  assert.equal(store.history(current()).at(-1)?.content, '小白 speaks')
  await command('/send {{.missing || hello}}')
  assert.equal(store.history(current()).at(-1)?.content, 'hello')
  store.variables.update(current(), { characterId: null, name: 'injected', value: 'name=小白 Hi | /hide 0' })
  const plain = commandRun.parse(await command('/ask {{getvar::injected}}', 200))
  assert.deepEqual(plain.operation, { type: 'ask', text: 'name=小白 Hi | /hide 0', expanded: true, commandInput: true })
  await command('/sendas {{getvar::injected}}', 400)
})

test('Program operands see prior writes. Failed plans publish no events and roll back every step', async (t) => {
  const { command, current, store, call } = setup(t)
  const saved: string[] = []
  store.hooks.on('message.saved', (event) => saved.push(event.text))
  const unregister = store.hooks.registerProgram('script', ({ source }) => [
    { type: 'write', key: 'color', text: 'blue' },
    { type: 'line', kind: 'player', text: '{{getvar::color}} {{input}}' },
    { type: 'visibility', range: source, excluded: true },
  ])
  assert.throws(() => store.hooks.registerCommand('script', () => undefined), { code: 'INVALID_HOOK_NAME' })
  const initial = current()
  await command('/script 99', 400)
  assert.deepEqual(current(), initial)
  assert.deepEqual(store.variables.read(current()).entries, [])
  assert.deepEqual(saved, [])
  await command('/script 0', 200)
  assert.deepEqual(saved, [])
  assert.equal(store.timeline.page(current())[0]!.excluded, true)
  assert.equal(store.timeline.page(current())[0]!.content, 'blue')
  assert.equal((await call('/commands', 'POST', { revision: initial.revision, command: '/script 0' })).status, 409)
  unregister()
  await command('/script 0', 400)
})

test('A read-only branch comparison resolves only shared variables and rejects stale or foreign leaves', async (t) => {
  const { store, current, call, command } = setup(t)
  await command('/send Start')
  const root = current()
  await command('/send Left')
  const first = store.variables.replace(current(), null, { path: 'left', score: 4 })
  store.switchTo(first, root.leaf!, false)
  await command('/send Right')
  const second = store.variables.replace(current(), null, { path: 'right' })
  const compare = (id: number, revision = second.revision) => call(`/branches/${id}?revision=${revision}`)
  const response = await compare(first.leaf!)
  assert.equal(response.status, 200)
  assert.deepEqual(((await response.json()) as { variables: object[] }).variables, [
    { key: 'path', from: '"right"', to: '"left"' },
    { key: 'score', to: '4' },
  ])
  assert.equal((await compare(first.leaf!, first.revision)).status, 409)
  const another = store.start(1, { actors: [], muted: [] })
  const foreign = store.play.append(another, { kind: 'player', text: 'Other' }).cursor
  assert.equal((await compare(foreign.leaf!)).status, 400)
  assert.deepEqual(current(), second)
})
