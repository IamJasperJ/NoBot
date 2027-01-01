import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { type TestContext, test } from 'node:test'
import { contentText, fauxAssistantMessage as say } from '@earendil-works/pi-ai'
import { describeOperation, operation } from '../shared/generation.ts'
import { ChatStore } from '../src/chats/store.ts'
import { parseCommand } from '../src/play/commands.ts'
import { ChatSession } from '../src/runtime/session.ts'
import { createWorkspace } from '../src/server/workspace.ts'
import { modelFixture } from './model-fixture.ts'
import { installFixture } from './tool-fixture.ts'

const install = modelFixture([{ id: 'quiet' }])
const model = 'deepseek/quiet'
function setup(t: TestContext) {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  const service = createWorkspace(store)
  t.after(() => service.close())
  const mock = install(t)
  const a = store.characters.create({ name: 'Guide', description: 'PRIVATE_CARD', greeting: 'Hello' })
  const initial = store.start(1, { actors: [a.id], muted: [] }, { model, scene: 'SCENE' })
  const off = store.play.append(initial, { kind: 'comment', text: 'SECRET' }).cursor
  const chat = store.play.append(off, { kind: 'player', text: 'Visible' }).cursor
  store.lore.add(1, [{ constant: true, content: 'LORE' }], chat)
  return { service, store, mock, chat }
}
const context = { mode: 'context', prompt: 'Write ideas', role: 'user' } as const
test('Quiet prompts share preset ordering, scene, lore scans and generation triggers with a scoped profile', (t) => {
  const { store } = setup(t)
  const card = store.characters.create({
    name: 'May',
    publicDescription: 'PUBLIC_CARD',
    description: 'PRIVATE_CARD',
    exampleDialogue: '<START>\nMay: PRIVATE_EXAMPLE',
    characterBook: { entries: [{ content: 'PRIVATE_BOOK', constant: true }] },
  })
  const preset = store.prompts.get('tavern').preset
  preset.prompts.find((p) => p.identifier === 'main')!.content = 'MAIN {{char}}'
  preset.prompts.push({ ...preset.prompts[0]!, identifier: 'for-quiet', content: 'DRAFT_ONLY', triggers: ['quiet'] })
  preset.order.push({ identifier: 'for-quiet', enabled: true })
  const promptPreset = store.prompts.create(preset).id
  const roster = { actors: [card.id], muted: [] }
  const options = { model, scene: 'PUBLIC_SCENE', promptPreset }
  const chat = store.start(1, roster, options)
  store.lore.add(
    1,
    [
      { keys: ['ideas'], triggers: ['quiet'], content: 'DRAFT_LORE' },
      { constant: true, triggers: ['normal'], content: 'NORMAL_ONLY' },
    ],
    chat,
  )
  function view(cursor: typeof chat, includeProfiles?: true) {
    const result = new ChatSession(store, cursor).preview(model, {
      type: 'quiet',
      request: { ...context, includeProfiles },
    })
    assert.ok(result.messages.at(-1)?.content.endsWith(context.prompt))
    return result.messages.map((m) => m.content).join('\n')
  }
  const plain = view(chat)
  for (const part of ['PUBLIC_CARD', 'DRAFT_LORE', 'DRAFT_ONLY', 'MAIN May', 'PUBLIC_SCENE'])
    assert.ok(plain.includes(part), plain)
  assert.doesNotMatch(plain, /NORMAL_ONLY|PRIVATE_/)
  const full = view(chat, true)
  for (const part of ['PRIVATE_CARD', 'PRIVATE_EXAMPLE', 'PRIVATE_BOOK']) assert.ok(full.includes(part), full)
  const world = store.worlds.create('Elsewhere')
  store.cast.add(world.id, card.id)
  const shared = view(store.start(world.id, roster, options), true)
  assert.match(shared, /PUBLIC_CARD/)
  assert.doesNotMatch(shared, /PRIVATE_|DRAFT_LORE/)
})
test('A quiet draft returns text without triggering tools, writes, or a public draft prompt', async (t) => {
  const { store, service, chat, mock } = setup(t)
  const parsed = parseCommand(store, chat, '/draft Write ideas')
  assert.equal(parsed.type, 'run')
  if (parsed.type !== 'run') return
  const op = parsed.operation
  assert.deepEqual(describeOperation(op), { type: 'quiet' })
  const session = new ChatSession(store, chat)
  installFixture(session)
  const preview = session.preview(model, op)
  assert.deepEqual(preview.tools, [])
  const body = JSON.stringify(preview.messages)
  for (const text of ['LORE', 'Visible', 'SCENE', context.prompt]) assert.ok(body.includes(text), body)
  assert.doesNotMatch(body, /SECRET|PRIVATE_CARD/)
  const before = store.history(chat)
  mock.setResponses([say('Idea {{user}}')])
  const job = service.jobs.start(chat, op)
  await job.finished
  assert.equal(job.state.phase, 'completed', job.state.error)
  assert.equal(job.state.saved, false)
  assert.equal(job.state.drafts[0]!.text, 'Idea {{user}}')
  assert.deepEqual(store.cursor(chat.id), chat)
  assert.deepEqual(store.history(chat), before)
  assert.equal(mock.state.callCount, 1)
})
test('Raw drafts keep literal roles, control the output budget and skip all history and lore', async (t) => {
  const { store, chat, mock } = setup(t)
  const rows = [
    { role: 'system', content: 'RULE' },
    { role: 'user', content: '{{user}} text' },
    { role: 'assistant', content: 'Context' },
    { role: 'user', content: 'Question' },
  ]
  const op = operation.parse({ type: 'quiet', request: { mode: 'raw', messages: rows, maxTokens: 78 } })
  const session = new ChatSession(store, chat)
  const history = t.mock.method(store, 'promptHistory')
  const lore = t.mock.method(store.lore, 'promptSteps')
  const view = session.preview(model, op)
  assert.deepEqual(
    view.messages.map(({ role, content }) => ({ role, content })),
    rows,
  )
  assert.equal(view.budget.output, 78)
  mock.setResponses([
    (request) => {
      const body = JSON.stringify(request.messages)
      assert.ok(body.includes('{{user}} text'), body)
      assert.doesNotMatch(body, /Hello|Visible|LORE|SCENE|SECRET|PRIVATE_CARD/)
      return say('answer')
    },
  ])
  if (op.type === 'quiet') assert.equal(contentText((await session.generate(model, op)).content), 'answer')
  assert.equal(history.mock.callCount(), 0)
  assert.equal(lore.mock.callCount(), 0)
  assert.deepEqual(store.cursor(chat.id), chat)
  for (const request of [
    { mode: 'raw', messages: [] },
    { mode: 'raw', messages: rows, apiKey: 'x' },
    { ...context, maxTokens: 0 },
  ]) {
    assert.equal(operation.safeParse({ type: 'quiet', request }).success, false)
  }
})
test('Quiet prompts read persistent injections without consuming them or affecting raw drafts', async (t) => {
  const { store, chat, mock } = setup(t)
  store.lore.add(1, [{ keys: ['SIGNAL'], content: 'INJECTED_LORE' }], chat)
  const cursor = store.metadata.replacePrompts(chat, [
    { id: 'signal', content: 'SIGNAL', position: 'after', role: 'system', depth: 0, should_scan: true, once: true },
  ])
  const session = new ChatSession(store, cursor)
  mock.setResponses([
    (request) => {
      const body = JSON.stringify(request.messages)
      assert.match(body, /SIGNAL/)
      assert.match(body, /INJECTED_LORE/)
      return say('answer')
    },
    say('sent'),
  ])
  await session.generate(model, { type: 'quiet', request: context })
  assert.equal(store.metadata.prompts(cursor).length, 1)
  const preview = session.preview(model, {
    type: 'quiet',
    request: { mode: 'raw', messages: [{ role: 'user', content: 'literal' }] },
  })
  assert.doesNotMatch(JSON.stringify(preview.messages), /SIGNAL|INJECTED_LORE/)
  await session.ask(model, 'ordinary turn')
  assert.deepEqual(store.metadata.prompts(session.currentChat!), [])
})
test('Draft requests require a live grant and cannot access chat context through a raw-only grant', async (t) => {
  const { service, store, chat, mock } = setup(t)
  const { plugins, app, panels } = service
  const id = 'example'
  await plugins.register({ id, name: id, apiVersion: 1, version: '1' }, async () => ({
    activate({ panel }) {
      panel({ title: 'Example', html: '<main></main>', permissions: ['messages.read', 'generation.draft'] })
    },
  }))
  await plugins.update(id, { enabled: true, revision: 0, values: {} })
  const { token } = panels.open(chat, id, 1, ['generation.draft'])
  const call = (args: unknown, tokenValue = token) =>
    app.request(`http://localhost/api/worlds/1/chats/${chat.id}/plugins/${id}/draft`, {
      method: 'POST',
      headers: { 'x-nobot': '1', 'content-type': 'application/json' },
      body: JSON.stringify({ args, revision: chat.revision, token: tokenValue }),
    })
  assert.equal((await call(context)).ok, false)
  assert.equal(mock.state.callCount, 0)
  mock.setResponses([say('one'), say('partial', { stopReason: 'length' }), say('two')])
  const raw = { mode: 'raw', messages: [{ role: 'user', content: 'Literal' }] }
  assert.deepEqual(await (await call(raw)).json(), { revision: chat.revision, result: 'one' })
  assert.deepEqual(await (await call(raw)).json(), { revision: chat.revision, result: 'partial', truncated: true })
  panels.revoke(token, 1, chat.id, id)
  assert.equal((await call(raw)).ok, false)
  const granted = panels.open(chat, id, 1, ['messages.read', 'generation.draft'])
  assert.deepEqual(await (await call(context, granted.token)).json(), { revision: chat.revision, result: 'two' })
  assert.deepEqual(store.cursor(chat.id), chat)
  assert.equal(mock.state.callCount, 3)
})

test('Private drafts hold the chat lock without publishing a reconnectable job or report', async (t) => {
  const { service, chat, mock } = setup(t)
  const { jobs } = service
  mock.setResponses([say('private')])
  const draft = jobs.requestDraft(chat, context, new AbortController().signal)
  assert.throws(() => jobs.assertIdle(chat), { code: 'CHAT_BUSY' })
  assert.equal(jobs.current(chat), undefined)
  assert.equal(jobs.pendingRuns().length, 1)
  const visible = jobs.activity.list()
  assert.equal(visible[0]?.kind, 'draft')
  assert.doesNotMatch(JSON.stringify(visible), /private|Write ideas/)
  const state = await draft
  assert.equal(jobs.activity.list().length, 0)
  assert.equal(state.drafts[0]?.text, 'private')
  assert.equal(jobs.find(chat, state.id), undefined)
  assert.equal(jobs.pendingRuns().length, 0)
  jobs.assertIdle(chat)
})
