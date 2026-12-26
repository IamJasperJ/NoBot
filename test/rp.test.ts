import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { type TestContext, test } from 'node:test'
import { contentText, fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai'
import { ChatStore } from '../src/chats/store.ts'
import { importPreset } from '../src/prompt/import.ts'
import { models } from '../src/providers/models.ts'
import { ChatSession } from '../src/runtime/session.ts'

const model = 'deepseek/rp'
function setup(t: TestContext) {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  const original = models.getProvider('deepseek')
  const key = process.env.DEEPSEEK_API_KEY
  const fake = fauxProvider({ provider: 'deepseek', models: [{ id: 'rp' }] })
  process.env.DEEPSEEK_API_KEY = 'fixture'
  models.setProvider(fake.provider)
  t.after(() => {
    if (original) models.setProvider(original)
    if (key === undefined) delete process.env.DEEPSEEK_API_KEY
    else process.env.DEEPSEEK_API_KEY = key
    store.close()
  })
  const player = store.characters.create({ name: 'Lin' })
  const first = store.characters.create({ name: 'Mia' })
  const second = store.characters.create({ name: 'Kai' })
  const roster = { player: player.id, actors: [first.id], muted: [] }
  return { store, roster, first, second, fake }
}

test('Direct chats use preset content and dialogue without adding an identity after reset', async (t) => {
  const { store, roster, fake } = setup(t)
  const chat = store.start(1, roster)
  const session = new ChatSession(store, chat)
  const ask = { type: 'ask' as const, text: '早安，{{char}}' }
  const preview = session.preview(model, ask)
  const rendered = '早安，Mia'
  assert.equal(session.agent.state.systemPrompt, '')
  assert.deepEqual(preview.messages, [
    {
      role: 'system',
      content: "Write Mia's next reply in a fictional chat between Mia and Lin.\n\n[Start a new Chat]",
    },
    { role: 'user', content: rendered },
  ])
  fake.setResponses([
    (ctx) => {
      assert.deepEqual(
        ctx.messages.map((m) => ({ role: m.role, content: contentText(m.content) })),
        preview.messages,
      )
      return fauxAssistantMessage('早。')
    },
    (ctx) => {
      assert.deepEqual(
        ctx.messages.map((m) => contentText(m.content)),
        [preview.messages[0]!.content, rendered, '早。'],
      )
      return fauxAssistantMessage('吃过早餐吗？')
    },
  ])
  await session.ask(model, ask.text)
  await session.follow(model)
  assert.deepEqual(
    session.history().map((m) => m.content),
    [rendered, '早。', '吃过早餐吗？'],
  )
  session.clear()
  assert.equal(session.agent.state.systemPrompt, '')
  assert.deepEqual(session.preview(model, ask).messages, [{ role: 'user', content: '早安，NoBot' }])
})

test('Group prompts nudge each speaker once and keep names out of saved replies', async (t) => {
  const { store, roster, second, fake } = setup(t)
  const chat = store.start(1, { ...roster, actors: [...roster.actors, second.id] }, { mode: 'all' })
  const session = new ChatSession(store, chat)
  fake.setResponses(
    ['Mia', 'Kai'].map((name) => (ctx) => {
      const wire = ctx.messages.map((m) => contentText(m.content)).join('\n')
      assert.match(wire, new RegExp(`Write ${name}'s next reply in a fictional chat between Mia, Kai and Lin`))
      assert.equal(wire.match(/Write the next reply only as/g)?.length, 1)
      assert.ok(wire.endsWith(`[Write the next reply only as ${name}.]`))
      assert.doesNotMatch(wire, /Continue your last message/)
      if (name === 'Kai') assert.ok(wire.includes('Mia: 先走吧。'))
      return fauxAssistantMessage(name === 'Mia' ? '先走吧。' : '好。')
    }),
  )
  await session.ask(model, '到哪儿去？')
  assert.deepEqual(
    session.history().map((m) => m.content),
    ['到哪儿去？', '先走吧。', '好。'],
  )
  const extended = session.preview(model, { type: 'continue' })
  assert.equal(extended.placements.filter((p) => p.id === 'continueNudge').length, 1)
  assert.ok(
    extended.messages.at(-1)?.content.endsWith('[Continue your last message without repeating its original content.]'),
  )
})

test('Previews and requests respect empty templates and disabled prompt blocks', async (t) => {
  const { store, roster, second, fake } = setup(t)
  const { preset } = importPreset({
    prompts: [{ identifier: 'main', content: 'unused' }],
    prompt_order: [{ order: [{ identifier: 'main', enabled: false }, { identifier: 'chatHistory' }] }],
    new_group_chat_prompt: '',
    group_nudge_prompt: '',
    continue_nudge_prompt: '',
    send_if_empty: '',
    names_behavior: -1,
  })
  const chat = store.start(
    1,
    { ...roster, actors: [...roster.actors, second.id] },
    { promptPreset: store.prompts.create(preset).id },
    '开场。',
  )
  const session = new ChatSession(store, chat)
  const only = [{ role: 'assistant', content: '开场。' }]
  for (const type of ['follow', 'continue'] as const) {
    const view = session.preview(model, { type })
    assert.deepEqual(view.messages, only)
    assert.deepEqual(view.placements, [])
  }
  fake.setResponses([
    (ctx) => {
      assert.deepEqual(
        ctx.messages.map((m) => ({ role: m.role, content: contentText(m.content) })),
        only,
      )
      return fauxAssistantMessage('下一句。')
    },
  ])
  await session.follow(model)
})

test('Tavern template overrides apply only to their intended prompt sections and operations', (t) => {
  const { store, roster, first } = setup(t)
  store.characters.update(first.id, {
    description: '值班人员',
    personality: '{{char}} 很安静',
    scenario: '{{user}} 回家',
    exampleDialogue: '<START>\n{{char}}: 嗨。',
  })
  const { preset } = importPreset({
    prompts: [{ identifier: 'main', content: 'MAIN {{char}}' }],
    new_chat_prompt: 'START {{char}}',
    new_example_chat_prompt: 'EX',
    personality_format: 'P {{personality}}',
    scenario_format: 'S {{scenario}}',
    wi_format: 'WI {0}',
    continue_nudge_prompt: 'CONT {{lastChatMessage}}',
    impersonation_prompt: 'DRAFT {{user}} {{char}}',
    send_if_empty: 'NEXT',
  })
  const chat = store.start(1, roster, { promptPreset: store.prompts.create(preset).id }, '下午好。')
  store.lore.add(1, [{ constant: true, position: 'after', content: '海风' }], chat)
  const session = new ChatSession(store, chat)
  const ask = session.preview(model, { type: 'ask', text: '收到。' })
  assert.deepEqual(ask.messages, [
    {
      role: 'system',
      content: 'MAIN Mia\n\n值班人员\n\nP Mia 很安静\n\nS Lin 回家\n\nWI 海风\n\nEX\nMia: 嗨。\n\nSTART Mia',
    },
    { role: 'assistant', content: '下午好。' },
    { role: 'user', content: '收到。' },
  ])
  assert.equal(session.preview(model, { type: 'follow' }).messages.at(-1)?.content, 'NEXT')
  assert.equal(session.preview(model, { type: 'continue' }).messages.at(-1)?.content, 'CONT 下午好。')
  const draft = session.preview(model, { type: 'impersonate', hint: '简短' })
  assert.equal(draft.messages.at(-1)?.content, 'DRAFT Lin Mia\n简短')
  assert.doesNotMatch(JSON.stringify(draft.messages), /MAIN|NEXT|CONT|值班人员/)
  const summary = session.preview(model, { type: 'summarize' })
  assert.doesNotMatch(JSON.stringify(summary.messages), /DRAFT|MAIN|NEXT|CONT|值班人员/)
})
test('Chat macros respect the history filter and resolve the actual mention before sending', async (t) => {
  const { store, roster, first, second, fake } = setup(t)
  const chat = store.start(1, { ...roster, actors: [first.id, second.id] }, { mode: 'natural' }, 'HIDDEN_FROM_PROMPT')
  store.hooks.use('history', () => [])
  const session = new ChatSession(store, chat)
  const text = '@Kai, {{char}} meets {{user}}. {{lastMessage}} {{random::a::b}}'
  const preview = session.preview(model, { type: 'ask', text })
  const previewText = preview.messages.map((m) => m.content)
  assert.doesNotMatch(previewText.join(' '), /HIDDEN_FROM_PROMPT/)
  assert.match(previewText.join(' '), /@Kai, Kai meets Lin\./)
  fake.setResponses([
    (ctx) => {
      assert.deepEqual(
        ctx.messages.map((m) => contentText(m.content)),
        previewText,
      )
      return fauxAssistantMessage('{{char}} greets {{user}}.')
    },
  ])
  await session.ask(model, text)
  assert.equal(session.history().at(-1)?.content, 'Kai greets Lin.')
})
test('Regeneration uses the former speaker and player, with read-only variables from this round', async (t) => {
  const { store, roster, second, fake } = setup(t)
  const { preset } = importPreset({ main_prompt: '{{setvar::scene::bridge}}Scene: {{.scene}}' })
  let chat = store.start(1, roster, { promptPreset: store.prompts.create(preset).id })
  chat = store.variables.update(chat, { macros: true, tools: false })
  const session = new ChatSession(store, chat)
  const template = '{{char}} / {{user}} / {{getvar::scene}}'
  fake.setResponses([fauxAssistantMessage(template), fauxAssistantMessage(`Again: ${template}`)])
  await session.ask(model, 'go')
  assert.equal(session.history().at(-1)?.content, 'Mia / Lin / bridge')
  chat = store.configure(session.currentChat!, {}, { actors: [second.id], player: null, muted: [] })
  const retry = new ChatSession(store, chat)
  await retry.retry(model)
  assert.equal(retry.history().at(-1)?.content, 'Again: Mia / Lin / bridge')
})
test('Flat chat presets, structured prompt overrides and unordered custom blocks survive import', (t) => {
  const { store, roster, first } = setup(t)
  store.characters.update(first.id, { description: 'Biography of {{char}}', alternateGreetings: ['Welcome {{user}}'] })
  const source = {
    main_prompt: 'Main {{char}}',
    nsfw_prompt: 'Extra',
    jailbreak_prompt: 'End {{user}}',
    impersonation_prompt: 'Write for {{user}}',
    temperature: 1.75,
    top_k: 60,
  }
  const { preset } = importPreset(source, 'Flat', undefined, true)
  assert.equal(preset.generation?.temperature, 1.75)
  assert.equal(preset.generation?.topK, 60)
  assert.equal(preset.formats.impersonation, source.impersonation_prompt)
  const preview = (p: typeof preset) => {
    const chat = store.start(1, roster, { promptPreset: store.prompts.create(p).id })
    return new ChatSession(store, chat)
      .preview(model, { type: 'ask', text: 'check' })
      .messages.map((m) => m.content)
      .join('\n')
  }
  assert.match(preview(preset), /Main Mia.*Extra.*End Lin/s)
  const merged = importPreset({
    ...source,
    prompts: [
      { identifier: 'main', content: 'New {{charDescription}} / {{greeting::1}}' },
      { identifier: 'custom', content: 'Custom {{model}} {{input}} {{maxResponse}}' },
      { identifier: 'disabled', enabled: false, content: 'hidden' },
    ],
  }).preset
  const wire = preview(merged)
  assert.match(wire, /New Biography of Mia \/ Welcome Lin/)
  assert.match(wire, /Custom rp check \d+/)
  assert.doesNotMatch(wire, /Main Mia|hidden/)
})
