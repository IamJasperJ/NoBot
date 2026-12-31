import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { type TestContext, test } from 'node:test'
import { contentText, fauxToolCall, fauxAssistantMessage as say } from '@earendil-works/pi-ai'
import { exportCard, parseCard } from '../src/characters/cards.ts'
import { ChatStore } from '../src/chats/store.ts'
import { matchLore, readBook } from '../src/lore/store.ts'
import { importPreset } from '../src/prompt/import.ts'
import { ChatSession } from '../src/runtime/session.ts'
import { modelFixture } from './model-fixture.ts'
import { installFixture } from './tool-fixture.ts'

const installModel = modelFixture([{ id: 'prompt' }, { id: 'small', contextWindow: 1500, maxTokens: 200 }])

const model = 'deepseek/prompt'
function setup(t: TestContext) {
  const db = new DatabaseSync(':memory:')
  const store = new ChatStore(db)
  const mock = installModel(t)
  t.after(() => store.close())
  const me = store.characters.create({ name: '玩家甲', description: '秘密继承人', publicDescription: '绘图员' })
  const a = store.characters.create({
    name: '角色甲',
    publicDescription: '教师',
    description: '角色甲的身世',
    personality: '细心',
    exampleDialogue: '<START>\n{{user}}: 来得及吗？\n{{char}}: 还赶得上。\n*她放下课本。*',
    systemPrompt: '{{original}} Follow the dialogue style.',
    postHistoryInstructions: 'Show nervous gestures.',
    extensions: { depth_prompt: { prompt: 'The teacher hesitates.', depth: 1, role: 'system' } },
  })
  const b = store.characters.create({ name: '角色乙', publicDescription: '画家', description: '角色乙的身世' })
  const world = store.worlds.create('测试世界', '测试场景', '出发后三天')
  for (const ch of [me, a, b]) store.cast.add(world.id, ch.id)
  const roster = { player: me.id, actors: [a.id], muted: [] }
  return { store, db, mock, a, b, world, roster, me }
}

test('Tavern and world presets place context around history and allow per-chat overrides', (t) => {
  const { store, roster, world } = setup(t)
  function request(worldId: number, promptPreset: string | null = null) {
    const chat = store.start(worldId, roster, { promptPreset })
    store.lore.add(worldId, [{ constant: true, position: 'after', content: '周末闭馆' }], chat)
    const preview = new ChatSession(store, chat).preview(model, { type: 'ask', text: '我在哪里？' })
    return preview.messages.map((m) => m.content).join('\n')
  }
  const tavern = /角色甲的身世.*周末闭馆.*还赶得上。.*我在哪里？.*Show nervous gestures/s
  assert.match(request(1), tavern)
  assert.match(
    request(world.id),
    /测试世界.*我在哪里？.*角色甲的身世.*周末闭馆.*还赶得上。.*出发后三天.*Show nervous gestures/s,
  )
  assert.match(request(world.id, 'tavern'), tavern)
})

test('Each speaker sees only permitted world context, dialogue, and tool calls', async (t) => {
  const { store, mock, a, b, world, roster, me } = setup(t)
  assert.equal(parseCard(exportCard(me)).publicDescription, '绘图员')
  const campus = store.start(world.id, roster, { title: '旧校区' })
  store.activate(world.id, campus.id)
  const landmark = store.atlas.writePoint(campus, { name: '纸条', detail: '蓝色代号', x: 5, y: 10, required: 0 })
  store.atlas.observe(campus, landmark)
  const source = new ChatSession(store, campus)
  mock.setResponses([say('我替你保管。')])
  await source.ask(model, '校区的暗号是落叶')
  store.lore.add(world.id, [{ constant: true, content: '校区口令' }], campus)
  store.lore.add(world.id, [
    { constant: true, characterIds: [a.id], content: '角色甲有备用钥匙' },
    { constant: true, content: '北桥已封闭' },
    { keys: ['蓝色代号', '秘密继承人', '落叶'], content: '不可触发的密道' },
  ])
  const classroom = store.start(world.id, { ...roster, actors: [a.id, b.id] }, { title: '教室', mode: 'all' })
  store.activate(world.id, classroom.id)
  const group = new ChatSession(store, classroom)
  installFixture(group)
  const preview = group.preview(model, { type: 'ask', text: '北桥能走吗？' })
  assert.equal(preview.preset, 'world')
  assert.equal(mock.state.callCount, 1)
  const inspect = (data: unknown) => {
    const all = JSON.stringify(data)
    for (const [index, text] of ['绘图员', '教师', '画家', '北桥已封闭', '出发后三天'].entries())
      assert.ok(all.includes(text), `Missing expected shared field ${index + 1}.`)
    for (const [index, text] of ['旧校区', '蓝色代号', '秘密继承人', '校区口令', '落叶', '不可触发的密道'].entries())
      assert.ok(!all.includes(text), `The prompt exposed restricted field ${index + 1}.`)
    return all
  }
  const first = inspect(preview)
  assert.match(first, /有备用钥匙/)
  assert.doesNotMatch(first, /角色乙的身世/)
  mock.setResponses([
    (ctx) => {
      inspect(ctx.messages)
      assert.deepEqual(
        ctx.messages.map((m) => contentText(m.content)),
        preview.messages.map((m) => m.content),
      )
      return say(fauxToolCall('fixture', {}), { stopReason: 'toolUse' })
    },
    (ctx) => {
      assert.equal(ctx.messages.at(-1)?.role, 'toolResult')
      assert.equal((inspect(ctx.messages).match(/有备用钥匙/g) ?? []).length, 1)
      return say([
        { type: 'thinking', thinking: '隐藏推理' },
        { type: 'text', text: '路封了。' },
      ])
    },
    (ctx) => {
      const all = inspect(ctx.messages)
      assert.match(all, /角色乙的身世/)
      assert.doesNotMatch(all, /角色甲的身世|有备用钥匙|隐藏推理|toolResult|toolCall|她放下课本/)
      assert.ok(all.includes('角色甲: 路封了。'))
      // Shared world settings stay fixed while the main prompt expands for each speaker.
      const secondSystem = contentText(ctx.messages[0]!.content)
      const firstSystem = preview.messages[0]!.content
      assert.match(firstSystem, /Write 角色甲's next reply/)
      assert.match(firstSystem, /Follow the dialogue style\./)
      assert.match(first, /Show nervous gestures\./)
      assert.doesNotMatch(all, /dialogue style|nervous gestures/)
      assert.equal(
        secondSystem,
        firstSystem.replace("Write 角色甲's", "Write 角色乙's").replace(' Follow the dialogue style.', ''),
      )
      return say('可从南门走。')
    },
  ])
  await group.ask(model, '北桥能走吗？')
  assert.deepEqual(
    group.history().map((m) => m.content),
    ['北桥能走吗？', '路封了。', '可从南门走。'],
  )
  assert.ok(store.transcript(group.currentChat!).some((m) => m.role === 'toolResult'))
  const target = group.participants.find((p) => p.characterId === b.id)!.id
  const revealed = group.preview(model, { type: 'ask', target, text: '我看到蓝色代号的纸条了。' })
  assert.match(JSON.stringify(revealed.messages), /不可触发的密道/)
  assert.doesNotMatch(JSON.stringify(revealed.messages), /有备用钥匙|隐藏推理|角色甲的身世/)
})

test('Tavern previews expand macros, examples, and card overrides without writing chat history', (t) => {
  const { store, roster } = setup(t)
  const base = store.prompts.get('tavern').preset
  const record = store.prompts.create({ ...base, preferCardPrompt: true, preferCardInstructions: true })
  const chat = store.start(1, roster, { promptPreset: record.id, scene: '{{user}} 在找 {{char}}。' })
  const session = new ChatSession(store, chat)
  const input = { type: 'ask' as const, text: '你好 {{char}}' }
  const view = session.preview(model, input)
  const first = view.messages[0]!.content
  assert.match(first, /Write 角色甲's next reply.*dialogue style/)
  assert.match(first, /秘密继承人/)
  assert.match(first, /玩家甲 在找 角色甲/)
  assert.match(first, /\[Example Chat\]\n玩家甲: 来得及吗？\n角色甲: 还赶得上。\n\*她放下课本。/)
  assert.match(view.messages.at(-1)!.content, /teacher hesitates.*你好/s)
  assert.match(view.messages.at(-1)!.content, /你好 角色甲.*Show nervous gestures/s)
  assert.ok(view.placements.some((p) => p.id === 'jailbreak' && p.requested === 'system' && p.role === 'user'))
  assert.equal(store.timeline.page(chat).length, 0)
  const locked = record.preset
  locked.prompts.find((p) => p.identifier === 'main')!.forbidOverrides = true
  locked.order.find((p) => p.identifier === 'dialogueExamples')!.enabled = false
  store.prompts.update(record.id, record.revision, locked)
  assert.doesNotMatch(JSON.stringify(session.preview(model, input).messages), /dialogue style|她放下课本/)
})

test('Previews apply imported order, triggers, roles, and depth without changing agent state', async (t) => {
  const { store, roster, mock } = setup(t)
  const ids = ['main', 'chatHistory', 'extra', 'disabled', 'retry', 'quiet']
  const { preset, unsupported } = importPreset({
    api_key: 'never-store',
    prompts: [
      { identifier: 'main', content: 'Play {{char}}.' },
      {
        identifier: 'extra',
        injection_position: 1,
        injection_depth: 1,
        injection_order: 4,
        role: 'user',
        content: 'Before the question',
      },
      { identifier: 'disabled', content: 'not selected' },
      { identifier: 'retry', content: 'NEW ROUTE', injection_trigger: ['swipe'] },
      { identifier: 'quiet', content: 'background', injection_trigger: ['quiet'] },
    ],
    prompt_order: [
      { character_id: 100001, order: ids.map((identifier) => ({ identifier, enabled: identifier !== 'disabled' })) },
    ],
  })
  assert.deepEqual(unsupported, [])
  assert.ok(!JSON.stringify(preset).includes('never-store'))
  const saved = store.prompts.create(preset)
  const chat = store.start(1, roster, { promptPreset: saved.id })
  const session = new ChatSession(store, chat)
  mock.setResponses([say('旧路线'), say('不要带入的下文')])
  await session.ask(model, '首问')
  const leaf = session.currentChat!.leaf!
  await session.ask(model, '次问')
  const before = JSON.stringify(session.agent.state.messages)
  const preview = session.preview(model, { type: 'retry', id: leaf })
  assert.equal(JSON.stringify(session.agent.state.messages), before)
  const text = preview.messages.map((m) => m.content).join('\n')
  assert.match(text, /Before the question.*首问.*NEW ROUTE/s)
  assert.doesNotMatch(
    JSON.stringify(session.preview(model, { type: 'retry', id: leaf, mode: 'regenerate' }).messages),
    /NEW ROUTE/,
  )
  assert.match(JSON.stringify(session.preview(model, { type: 'summarize' }).messages), /background/)
  assert.doesNotMatch(text, /旧路线|下文|not selected|background/)
  assert.doesNotMatch(JSON.stringify(session.preview(model, { type: 'ask', text: '再问' }).messages), /NEW ROUTE/)
})

test('Lore activation respects primary and secondary keys, constants, enabled flags, and length limits', (t) => {
  const { store, world, roster } = setup(t)
  const book = readBook({
    entries: {
      a: { key: ['rain'], keysecondary: ['雪'], selective: true, content: '同行', order: 200 },
      b: { constant: true, content: '北方' },
      c: { constant: true, disable: true, content: '禁用' },
    },
  })
  assert.deepEqual(matchLore(book, 'RAIN'), ['北方'])
  assert.deepEqual(matchLore(book, 'RAIN雪'), ['北方'])
  assert.deepEqual(matchLore(book, 'RAIN 雪'), ['同行', '北方'])
  assert.deepEqual(matchLore(book, 'rain 雪', 2), ['同行'])
  assert.throws(() => store.lore.add(1, book))
  store.lore.add(world.id, book)
  const chat = store.start(world.id, roster)
  store.lore.add(world.id, [book[1]!], chat)
  assert.equal(store.lore.list(world.id, chat).length, 4)
  assert.equal(store.lore.list(world.id).length, 3)
})

test('Lore and story time stay within their world and dynamic prompts last one turn', async (t) => {
  const { store, world, a, roster, mock } = setup(t)
  const other = store.worlds.create('山城')
  store.cast.add(other.id, a.id)
  const chat = store.start(world.id, roster)
  const remote = store.start(other.id, { actors: [a.id], muted: [] })
  store.lore.add(world.id, [{ constant: true, content: '小镇庆典' }])
  store.lore.add(other.id, [{ constant: true, content: '山城夜市' }])
  const session = new ChatSession(store, chat)
  mock.setResponses([
    (ctx) => {
      const text = JSON.stringify(ctx.messages)
      assert.match(text, /小镇庆典/)
      assert.match(text, /出发后三天/)
      assert.doesNotMatch(text, /山城夜市/)
      return say('甲')
    },
    (ctx) => {
      const text = JSON.stringify(ctx.messages)
      assert.doesNotMatch(text, /出发后三天/)
      assert.equal(text.match(/小镇庆典/g)?.length, 1)
      return say('乙')
    },
  ])
  await session.ask(model, '第一句')
  assert.doesNotMatch(JSON.stringify(session.agent.state.messages), /小镇庆典|出发后三天/)
  const next = store.configure(session.currentChat!, { syncWorldTime: false })
  await new ChatSession(store, next).ask(model, '第二句')
  const remotePrompt = new ChatSession(store, remote).preview(model, { type: 'ask', text: '你好' })
  const text = JSON.stringify(remotePrompt.messages)
  assert.match(text, /山城夜市/)
  assert.doesNotMatch(text, /小镇庆典|出发后三天/)
})

test('Lore effects follow visible messages and remain uncommitted on preview or failure', async (t) => {
  const { store, roster, mock, db } = setup(t)
  const chat = store.start(1, roster, {
    authorNote: { text: '偶数轮', depth: 0, role: 'system', order: 100, interval: 2 },
  })
  store.lore.add(
    1,
    readBook({
      entries: [
        { key: ['校门'], content: '旧校区', extensions: { position: 0, scanDepth: 1, sticky: 3, cooldown: 1 } },
        { key: ['旧校区'], content: '校门的背景', extensions: { position: 4, depth: 0, scanDepth: 1 } },
        { key: ['旧校区'], content: '拒绝递归', extensions: { excludeRecursion: true } },
        { constant: true, content: '零概率', extensions: { probability: 0 } },
        { constant: true, content: '稍后出现', extensions: { delay: 2 } },
      ],
    }),
    chat,
  )
  const session = new ChatSession(store, chat)
  const show = (text: string) => session.preview(model, { type: 'ask', text })
  const n = () => db.prepare('SELECT count(*) AS n FROM lore_activations').get()!.n
  const preview = show('校门')
  assert.ok(preview.placements.some((p) => p.reason === 'recursive' && p.placement === 0))
  assert.doesNotMatch(JSON.stringify(preview.messages), /零概率|拒绝递归|稍后出现|偶数轮/)
  assert.equal(n(), 0)
  mock.setResponses([say(''), say('一'), say('二'), say('三')])
  await assert.rejects(session.ask(model, '校门'))
  assert.equal(n(), 0)
  await session.ask(model, '校门')
  assert.equal(n(), 1)
  const second = show('下一句')
  assert.ok(second.placements.some((p) => p.reason === 'sticky'))
  assert.match(JSON.stringify(second.messages), /偶数轮/)
  assert.match(JSON.stringify(second.messages), /稍后出现/)
  await session.ask(model, '下一句')
  assert.ok(show('校门').excluded.some((p) => p.reason === 'cooldown'))
  await session.ask(model, '再下一句')
  assert.ok(show('校门').placements.some((p) => p.reason === 'keyword'))
  session.edit(Number(session.history()[0]!.id), '改掉触发词')
  assert.equal(n(), 0)
})
test('Small contexts drop complete turns, retain required content, and identify over-budget blocks', (t) => {
  const { store, roster, a } = setup(t)
  store.characters.update(a.id, { exampleDialogue: `<START>\n{{user}}: ${'较长示例'.repeat(500)}\n{{char}}: 最后一行` })
  const chat = store.start(1, roster)
  const saved = store.saveRound(
    chat,
    { role: 'user', content: '旧问题', timestamp: 1 },
    [{ steps: [say('过长的旧回答'.repeat(900))] }],
    1,
  )
  const session = new ChatSession(store, saved)
  const view = session.preview('deepseek/small', { type: 'ask', text: '留下今天的问题' })
  assert.equal(view.omittedMessages, 2)
  assert.ok(view.excluded.some((x) => x.id === 'dialogueExamples' && x.reason === 'budget'))
  assert.doesNotMatch(JSON.stringify(view.messages), /旧问题|旧回答|最后一行/)
  assert.match(JSON.stringify(view.messages), /留下今天的问题/)
  assert.ok(view.tokens + view.budget.margin + view.budget.output <= view.budget.window)
  assert.throws(() => session.preview('deepseek/small', { type: 'ask', text: '输入'.repeat(2000) }), /chatHistory/)
})

test('Lore changes during generation invalidate the entire turn and its effects', async (t) => {
  const { store, world, roster, mock, db } = setup(t)
  const current = store.start(world.id, roster)
  store.lore.add(world.id, [{ constant: true, content: '潮汐', sticky: 3 }], current)
  const session = new ChatSession(store, current)
  mock.setResponses([
    () => {
      store.lore.add(world.id, [{ constant: true, content: '紧急封桥' }])
      return say('旧状态')
    },
    (ctx) => {
      assert.match(JSON.stringify(ctx.messages), /紧急封桥/)
      return say('新状态')
    },
  ])
  await assert.rejects(session.ask(model, '还能过去吗？'), { code: 'PROMPT_CONTEXT_CONFLICT' })
  assert.equal(session.history().length, 0)
  assert.equal(db.prepare('SELECT count(*) AS n FROM lore_activations').get()?.n, 0)
  await session.ask(model, '还能过去吗？')
  assert.equal(session.history().length, 2)
})

test('Lore timers follow the selected branch and count follow-up messages', async (t) => {
  const { store, roster, mock } = setup(t)
  const chat = store.start(1, roster)
  store.lore.add(1, [{ keys: ['星星'], content: '天文台', sticky: 4, scanDepth: 1 }], chat)
  const session = new ChatSession(store, chat)
  mock.setResponses([say('第一条'), say('第二条'), say('接话'), say('另一条')])
  await session.ask(model, '开头')
  const first = session.currentChat!.leaf!
  await session.ask(model, '星星')
  await session.follow(model)
  const active = session.currentChat!.leaf!
  const preview = () =>
    session.preview(model, { type: 'ask', text: '天亮了吗？' }).placements.some((p) => p.reason === 'sticky')
  assert.equal(preview(), true)
  await session.retry(model, first)
  assert.equal(preview(), false)
  session.switchTo(active)
  assert.equal(preview(), true)
})
test('Private lore cannot trigger recursive or sticky effects for others or widen cross-world access', async (t) => {
  const { world, store, a, b, mock, roster } = setup(t)
  const outsider = store.characters.create({ name: '另一世界的角色' })
  assert.throws(() => store.lore.add(world.id, [{ constant: true, content: '秘密', characterIds: [outsider.id] }]), {
    code: 'CHARACTER_WORLD_MISMATCH',
  })
  const restricted = readBook({
    entries: [{ keys: ['潮水'], content: '限制信息', characterFilter: [{ name: 'Alice' }] }],
  })
  assert.equal(restricted.length, 0)
  const chat = store.start(world.id, { ...roster, actors: [a.id, b.id] })
  store.lore.add(world.id, [
    { characterIds: [a.id], constant: true, content: '隐藏校区' },
    { keys: ['隐藏校区'], content: '只有她知道的水路', sticky: 4 },
  ])
  const session = new ChatSession(store, chat)
  mock.setResponses([
    (ctx) => {
      assert.match(JSON.stringify(ctx.messages), /只有她知道的水路/)
      return say('保密。')
    },
  ])
  await session.ask(model, '出发')
  const preview = session.preview(model, { type: 'ask', text: '下一站' })
  assert.doesNotMatch(JSON.stringify(preview), /隐藏校区|只有她知道的水路/)
})

test('Join mode respects roster order and muting and exposes only public profiles in custom worlds', (t) => {
  const { world, store, a, b, roster } = setup(t)
  const base = store.prompts.get('tavern').preset
  const selected = store.prompts.create({ ...base, groupMode: 'join', includeMuted: false })
  const members = { ...roster, actors: [a.id, b.id], muted: [b.id] }
  const options = { promptPreset: selected.id }
  const tavern = new ChatSession(store, store.start(1, members, options))
  const first = tavern.preview(model, { type: 'ask', text: '早安' })
  assert.doesNotMatch(JSON.stringify(first.messages), /角色乙的身世/)
  const target = tavern.participants.find((p) => p.characterId === b.id)!.id
  const second = tavern.preview(model, { type: 'ask', target, text: '早安' })
  assert.match(JSON.stringify(second.messages), /角色甲的身世.*角色乙的身世/)
  const scene = new ChatSession(store, store.start(world.id, { ...members, muted: [] }, options))
  const prompt = JSON.stringify(scene.preview(model, { type: 'ask', text: '早安' }).messages)
  assert.match(prompt, /画家/)
  assert.doesNotMatch(prompt, /秘密继承人|角色乙的身世/)
})
test('V2 cards override main and post-history prompts without exposing author metadata', async (t) => {
  const { store, roster, mock } = setup(t)
  const card = store.characters.create(
    parseCard({
      spec: 'chara_card_v2',
      spec_version: '2.0',
      data: {
        name: '回声',
        first_mes: '你好，<USER>。',
        description: '送信人',
        scenario: '{{char}} 在海边',
        system_prompt: 'Only speak as <BOT>. Place: {{scenario}}.',
        post_history_instructions: '{{original}} Keep the envelope.',
        mes_example: '<START>\n<USER>: 在吗？\n<BOT>: 在。{{newline}}*轻敲窗*\n<start>\n{{user}}: 早\n{{char}}: 早安',
        creator: '作者名',
        character_version: '绝密版本',
        tags: ['幕后标签'],
        creator_notes: '编辑备注',
        extensions: { depth_prompt: { prompt: 'Near {{user}}', depth: 1, role: 'user' } },
      },
    }),
  )
  const preset = store.prompts.get('tavern').preset
  preset.prompts.find((p) => p.identifier === 'jailbreak')!.content = 'Wait for {{user}}.'
  const saved = store.prompts.create(preset)
  const chat = store.start(1, { ...roster, actors: [card.id] }, { promptPreset: saved.id })
  const session = new ChatSession(store, chat)
  const input = { type: 'ask' as const, text: '信里写了什么？' }
  const view = session.preview(model, input)
  const text = view.messages.map((m) => m.content).join('\n')
  assert.match(text, /^Only speak as 回声\. Place: 回声 在海边\./)
  assert.match(text, /回声 在海边/)
  assert.equal(view.placements.filter((b) => b.id === 'dialogueExamples').length, 2)
  assert.match(text, /玩家甲: 在吗？\n回声: 在。\n\*轻敲窗\*/)
  assert.match(text, /你好，玩家甲。.*Near 玩家甲.*信里写了什么？.*Wait for 玩家甲\. Keep the envelope\.$/s)
  assert.doesNotMatch(text, /Write 回声|编辑备注|作者名|幕后标签|绝密版本|<start>|\{\{/i)
  mock.setResponses([
    (ctx) => {
      assert.deepEqual(
        ctx.messages.map((m) => contentText(m.content)),
        view.messages.map((m) => m.content),
      )
      return say('明早见。')
    },
  ])
  await session.ask(model, input.text)
  assert.deepEqual(
    session.history().map((m) => m.content),
    ['你好，玩家甲。', input.text, '明早见。'],
  )
  const show = () =>
    session
      .preview(model, input)
      .messages.map((m) => m.content)
      .join('\n')
  preset.preferCardPrompt = false
  preset.prompts.find((p) => p.identifier === 'jailbreak')!.forbidOverrides = true
  const changed = store.prompts.update(saved.id, saved.revision, preset)
  assert.match(show(), /Write 回声.*Wait for 玩家甲\.$/s)
  assert.doesNotMatch(show(), /Only speak|Keep the envelope/)
  preset.preferCardPrompt = true
  preset.prompts.find((p) => p.identifier === 'jailbreak')!.forbidOverrides = false
  store.prompts.update(saved.id, changed.revision, preset)
  store.characters.update(card.id, { systemPrompt: '  ', postHistoryInstructions: '' })
  assert.match(show(), /Write 回声.*Wait for 玩家甲\.$/s)
})

test('Embedded lore respects its own budget and shares context with chat lore in insertion order', (t) => {
  const { store, roster, a } = setup(t)
  const entry = (content: string, insertion_order: number, priority: number, position = 'before_char') => ({
    constant: true,
    enabled: true,
    keys: [],
    extensions: {},
    content,
    insertion_order,
    priority,
    position,
  })
  const entries = [
    entry('SECOND', 20, 100),
    entry('FIRST', 10, 80),
    entry('LOW', 1, 1),
    entry('LAST', 1, 90, 'after_char'),
    { ...entry('OFF', 0, 999), enabled: false },
  ]
  store.characters.update(a.id, { characterBook: { entries, token_budget: 7 } })
  const chat = store.start(1, roster)
  store.lore.add(1, [{ constant: true, content: '会话条目' }], chat)
  const session = new ChatSession(store, chat)
  const show = () => session.preview(model, { type: 'ask', text: '早上好' })
  const preview = show()
  const content = preview.messages[0]!.content
  assert.match(content, /FIRST.*SECOND.*角色甲的身世.*LAST/s)
  assert.match(content, /会话条目/)
  assert.doesNotMatch(content, /LOW|OFF/)
  assert.equal(preview.excluded.filter((x) => x.reason === 'cardBudget').length, 1)
  store.characters.update(a.id, { characterBook: { entries, token_budget: 0 } })
  const noCard = show().messages[0]!.content
  assert.match(noCard, /会话条目/)
  assert.doesNotMatch(noCard, /FIRST|SECOND|LOW|OFF|LAST/)
})

test('V2 lore respects scan depth, secondary keys, case, word boundaries, recursion, and speaker privacy', (t) => {
  const { store, roster, a, b, world } = setup(t)
  const book = {
    scan_depth: 1,
    recursive_scanning: true,
    entries: [
      {
        keys: ['Port'],
        content: '海图',
        selective: true,
        secondary_keys: ['{{user}}'],
        extensions: { case_sensitive: true, match_whole_words: true },
      },
      { keys: ['海图'], content: '航路', extensions: { delay_until_recursion: true, prevent_recursion: true } },
      { keys: ['航路'], content: '第三层' },
      { keys: ['海图'], content: '不可递归', extensions: { exclude_recursion: true } },
      { keys: ['前文'], content: '不该读取' },
      { keys: ['前文'], content: '深度覆盖', extensions: { scan_depth: 2 } },
      { keys: ['开门'], content: '忽略次级词', secondary_keys: ['缺失'] },
    ],
  }
  store.characters.update(a.id, { characterBook: book })
  const chat = store.start(world.id, { ...roster, actors: [a.id, b.id] }, {}, '前文')
  const session = new ChatSession(store, chat)
  const show = (text: string, who = a.id) =>
    session
      .preview(model, {
        type: 'ask',
        text,
        target: session.participants.find((p) => p.characterId === who)!.id,
      })
      .messages.map((m) => m.content)
      .join('\n')
  const loaded = show('Port 玩家甲 开门')
  for (const [index, word] of ['海图', '航路', '深度覆盖', '忽略次级词'].entries())
    assert.ok(loaded.includes(word), `Missing expected lore entry ${index + 1}.`)
  assert.doesNotMatch(loaded, /不可递归|第三层|不该读取/)
  assert.match(show('Port'), /海图/)
  for (const question of ['port 玩家甲', 'Airport 玩家甲', 'Porter 玩家甲']) assert.doesNotMatch(show(question), /海图/)
  assert.doesNotMatch(show('Port 玩家甲 开门', b.id), /海图|航路|深度覆盖|忽略次级词/)
  const unnamed = store.prompts.create({ ...store.prompts.get('world').preset, includeNames: false })
  const isolated = store.start(world.id, roster, { promptPreset: unnamed.id })
  const hiddenName = new ChatSession(store, isolated).preview(model, { type: 'ask', text: 'Port' })
  assert.doesNotMatch(JSON.stringify(hiddenName.messages), /海图/)
  store.characters.update(a.id, { characterBook: { ...book, recursive_scanning: false } })
  const flat = show('Port 玩家甲')
  assert.match(flat, /海图/)
  assert.doesNotMatch(flat, /航路/)
})

test('Persona placement respects role, note timing and explicit macro use', (t) => {
  const { store, roster, me } = setup(t)
  const chat = store.start(1, roster, {
    authorNote: { text: 'Note marker', depth: 1, interval: 1, order: 100, role: 'user' },
  })
  const preview = () => new ChatSession(store, chat).preview(model, { type: 'ask', text: 'Question' })
  for (const position of ['noteBefore', 'noteAfter'] as const) {
    const personaInjection = { position, role: 'system' as const, depth: 0 }
    store.characters.update(me.id, { personaInjection })
    const prompt = preview()
    const placed = prompt.placements.filter((b) => b.id === 'personaDescription')
    assert.equal(placed.length, 1)
    assert.equal(placed[0]?.placement, 1)
    assert.equal(placed[0]?.requested, 'user')
    const body = prompt.messages.map((m) => m.content).join('\n')
    assert.equal(body.indexOf('秘密继承人') < body.indexOf('Note marker'), position === 'noteBefore')
    assert.deepEqual(parseCard(exportCard(store.characters.get(me.id))).personaInjection, personaInjection)
  }
  const disabled = store.configure(chat, {
    authorNote: { text: 'Note marker', depth: 1, interval: 0, order: 100, role: 'user' },
  })
  const session = new ChatSession(store, disabled)
  const ask = { type: 'ask' as const, text: 'Question' }
  assert.doesNotMatch(JSON.stringify(session.preview(model, ask).messages), /秘密继承人|Note marker/)
  store.characters.update(me.id, { personaInjection: { position: 'none', depth: 2, role: 'system' } })
  assert.doesNotMatch(JSON.stringify(session.preview(model, { type: 'impersonate' }).messages), /秘密继承人/)
  const explicit = store.configure(disabled, {
    authorNote: { text: '{{persona}}', depth: 1, interval: 1, order: 100, role: 'system' },
  })
  assert.match(JSON.stringify(new ChatSession(store, explicit).preview(model, ask).messages), /秘密继承人/)
})

test('Persona placement inherits through world and chat overrides without exposing the private profile', (t) => {
  const { store, roster, world, me } = setup(t)
  store.characters.update(me.id, { personaInjection: { position: 'none', depth: 2, role: 'system' } })
  store.cast.update(world.id, me.id, { personaInjection: { position: 'depth', depth: 0, role: 'assistant' } })
  const chat = store.start(world.id, roster)
  const ask = { type: 'ask' as const, text: 'Question' }
  const result = new ChatSession(store, chat).preview(model, ask)
  const placed = result.placements.find((b) => b.id === 'personaDescription')
  assert.equal(placed?.requested, 'assistant')
  assert.equal(placed?.placement, 0)
  assert.match(JSON.stringify(result.messages), /绘图员/)
  assert.doesNotMatch(JSON.stringify(result.messages), /秘密继承人/)
  const participantId = store.participants.list(chat).find((m) => m.controller === 'human')!.id
  const edited = store.changeParticipant(chat, world.id, {
    type: 'edit',
    participantId,
    patch: { personaInjection: { position: 'noteAfter' } },
  })
  const next = new ChatSession(store, edited).preview(model, ask)
  assert.equal(next.placements.find((b) => b.id === 'personaDescription')?.placement, 4)
  assert.equal(store.characters.get(me.id).personaInjection?.position, 'none')
  assert.throws(() => store.cast.update(world.id, me.id, { personaInjection: { position: 'depth', depth: -1 } }))
})
