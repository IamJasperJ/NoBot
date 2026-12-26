import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { type TestContext, test } from 'node:test'
import { contentText, fauxProvider, fauxAssistantMessage as say } from '@earendil-works/pi-ai'
import type { RegexRule, RuleSet } from '../shared/regex.ts'
import { ChatStore } from '../src/chats/store.ts'
import { models } from '../src/providers/models.ts'
import { applyRules } from '../src/regex/apply.ts'
import { ChatSession } from '../src/runtime/session.ts'
import { createApp } from '../src/server/app.ts'

const rule: RegexRule = {
  name: '去掉编号',
  pattern: 'raw-(\\d+)',
  flags: 'gi',
  replacement: '显示$1',
  enabled: true,
  priority: 10,
  scope: 'display',
  role: 'both',
}

function setup(t: TestContext, greeting = 'RAW-1 raw-2') {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  const service = createApp(store)
  t.after(() => service.close())
  const actor = store.characters.create({ name: '小艾', greeting })
  const roster = { actors: [actor.id], muted: [] as string[] }
  const chat = store.start(1, roster, {}, 0)
  const path = `http://localhost/api/worlds/1/chats/${chat.id}/regex`
  async function request(method = 'GET', body?: unknown, id?: string) {
    return service.app.request(id ? `${path}/${id}` : path, {
      method,
      headers: { 'content-type': 'application/json', 'x-nobot': '1' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  }
  return { store, chat, request, roster }
}

test('Rules are isolated by chat, applied in order, versioned through deletion, and never stored as message edits', async (t) => {
  const { store, chat, request, roster } = setup(t)
  const other = store.start(1, roster, {}, 0)
  const before = store.timeline.page(chat)
  assert.deepEqual(await (await request()).json(), { revision: 0, rules: [] })
  for (const invalid of [
    { pattern: '(' },
    { flags: 'gg' },
    { flags: 'y' },
    { scope: 'write' },
    { role: 'tool' },
    { code: 'x' },
  ]) {
    assert.equal((await request('POST', { revision: 0, rule: { ...rule, ...invalid } })).status, 400)
  }
  const second = { ...rule, pattern: '显示', flags: '', replacement: '首条', priority: 20 }
  const saved = await request('POST', { revision: 0, rule: second })
  assert.equal(saved.status, 201)
  const id = ((await saved.json()) as RuleSet).rules[0]!.id
  assert.equal((await request('POST', { revision: 0, rule })).status, 409)
  const added = await request('POST', { revision: 1, rule })
  const ordered = (await added.json()) as RuleSet
  assert.deepEqual(
    ordered.rules.map((r) => r.priority),
    [10, 20],
  )
  assert.equal(store.timeline.page(chat)[0]?.displayContent, '首条1 显示2')
  assert.equal(store.timeline.page(chat)[0]?.content, before[0]!.content)
  assert.equal(store.timeline.page(other)[0]?.displayContent, undefined)
  assert.deepEqual(store.regex.list(other), { revision: 0, rules: [] })
  assert.equal((await request('PUT', { revision: 1, rule: second }, id)).status, 409)
  assert.equal((await request('PUT', { revision: 2, rule: { ...second, enabled: false } }, id)).status, 200)
  assert.equal(store.timeline.page(chat)[0]?.displayContent, '显示1 显示2')
  assert.equal((await request('DELETE', { revision: 2 }, id)).status, 409)
  assert.equal((await request('DELETE', { revision: 3 }, id)).status, 200)
  const empty = await request('DELETE', { revision: 4 }, ordered.rules[0]!.id)
  assert.deepEqual(await empty.json(), { revision: 5, rules: [] })
  assert.deepEqual(store.timeline.page(chat), before)
  assert.equal((await request('POST', { revision: 0, rule })).status, 409)
})

test('The model and preview share context substitutions while storage, copy and export retain the original text', async (t) => {
  const { store, chat } = setup(t)
  const prior = models.getProvider('deepseek')
  const previous = process.env.DEEPSEEK_API_KEY
  const fake = fauxProvider({ provider: 'deepseek', models: [{ id: 'regex' }] })
  const model = 'deepseek/regex'
  models.setProvider(fake.provider)
  process.env.DEEPSEEK_API_KEY = 'fake'
  t.after(() => {
    if (prior) models.setProvider(prior)
    if (previous === undefined) delete process.env.DEEPSEEK_API_KEY
    else process.env.DEEPSEEK_API_KEY = previous
  })
  store.regex.change(chat, 0, undefined, { ...rule, role: 'assistant' })
  store.regex.change(chat, 1, undefined, { ...rule, scope: 'context', role: 'user', replacement: '玩家$1' })
  store.regex.change(chat, 2, undefined, { ...rule, scope: 'context', role: 'assistant', replacement: '角色$1' })
  const session = new ChatSession(store, chat)
  const ask = { type: 'ask' as const, text: 'raw-3' }
  const preview = session.preview(model, ask)
  const body = preview.messages.map((m) => m.content).join('\n')
  assert.match(body, /角色1 角色2/)
  assert.match(body, /玩家3/)
  assert.doesNotMatch(body, /raw-|显示/i)
  fake.setResponses([
    (ctx) => {
      assert.deepEqual(
        ctx.messages.map((m) => contentText(m.content)),
        preview.messages.map((m) => m.content),
      )
      return say('RAW-4')
    },
  ])
  await session.ask(model, ask.text)
  const current = session.currentChat!
  const lines = store.timeline.page(current)
  assert.deepEqual(
    lines.map((m) => m.displayContent),
    ['显示1 显示2', undefined, '显示4'],
  )
  const original = ['RAW-1 raw-2', 'raw-3', 'RAW-4']
  assert.deepEqual(
    lines.map((m) => m.content),
    original,
  )
  assert.deepEqual(
    Array.from(store.timeline.visible(current), (m) => m.text),
    original,
  )
  assert.deepEqual(
    store.transcript(current).map((m) => contentText(m.content)),
    original,
  )
  assert.deepEqual(
    session.agent.state.messages.slice(1).map((m) => contentText(m.content)),
    original,
  )
  assert.equal(store.timeline.page(current, current.leaf!, 1)[0]?.content, 'raw-3')
  const following = session.preview(model, { type: 'follow' })
  assert.match(JSON.stringify(following.messages), /角色4/)
  assert.match(JSON.stringify(following.messages), /玩家3/)
})

test('Replacement tokens are data, zero-length matches advance, and resource limits are explicit', (t) => {
  const replace = (text: string, patch: Partial<RegexRule>) =>
    applyRules([{ ...rule, ...patch }], (transform) => transform('user', text))
  assert.equal(replace('raw-8', { replacement: '$$ $& $1 $2' }), '$ raw-8 8 $2')
  assert.equal(replace('💬', { pattern: '(?=.)', flags: 'gu', replacement: '!' }), '!💬')
  assert.equal(replace('raw-8', { replacement: '' }), '')
  assert.throws(() => replace('a'.repeat(1000), { pattern: '(a+)', replacement: '$1'.repeat(200) }), {
    code: 'REGEX_OUTPUT_LIMIT',
  })
  const { store, chat } = setup(t, `${'a'.repeat(80)}!`)
  const slow = { ...rule, pattern: '^(a+)+$' }
  store.regex.change(chat, 0, undefined, slow)
  const original = store.timeline.page(chat)[0]!
  assert.match(original.displayError!, /超时/)
  assert.equal(original.displayContent, undefined)
  assert.equal(original.content, `${'a'.repeat(80)}!`)
  store.regex.change(chat, 1, undefined, { ...slow, scope: 'context' })
  const session = new ChatSession(store, chat)
  assert.throws(() => session.preview('compatible/demo', { type: 'ask', text: 'hello' }), { code: 'REGEX_TIMEOUT' })
})
