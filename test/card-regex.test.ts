import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { type TestContext, test } from 'node:test'
import type { RuleSet } from '../shared/regex.ts'
import { exportCard } from '../src/characters/cards.ts'
import type { Character } from '../src/characters/character.ts'
import { type ChatCursor, ChatStore } from '../src/chats/store.ts'
import { exportHistory } from '../src/play/exchange.ts'
import { ChatSession } from '../src/runtime/session.ts'
import { createWorkspace } from '../src/server/workspace.ts'

const script = {
  scriptName: '标号',
  findRegex: '/raw-(\\d+)/g',
  replaceString: 'card-$1',
  placement: [1, 2],
  markdownOnly: false,
  promptOnly: false,
  disabled: false,
  trimStrings: [],
}

function setup(t: TestContext) {
  const service = createWorkspace(new ChatStore(new DatabaseSync(':memory:')))
  t.after(() => service.close())
  function request(path: string, method = 'GET', body?: unknown) {
    return service.app.request(`http://localhost/api/${path}`, {
      method,
      headers: { 'content-type': 'application/json', 'x-nobot': '1' },
      body: body instanceof Uint8Array ? new Uint8Array(body) : JSON.stringify(body),
    })
  }
  const path = (chat: ChatCursor) => `worlds/${chat.worldId}/chats/${chat.id}/regex`
  async function list(chat: ChatCursor) {
    const res = await request(path(chat))
    assert.equal(res.status, 200)
    return (await res.json()) as RuleSet
  }
  function put(chat: ChatCursor, state: RuleSet, id: string, enabled: number[]) {
    const card = state.cards?.find((c) => c.characterId === id)
    assert.ok(card)
    return request(`${path(chat)}/cards/${id}`, 'PUT', {
      revision: state.revision,
      fingerprint: card.fingerprint,
      enabled,
    })
  }
  async function enable(chat: ChatCursor, id: string, enabled = [0]) {
    const res = await put(chat, await list(chat), id, enabled)
    assert.equal(res.status, 200)
    return (await res.json()) as RuleSet
  }
  return { store: service.store, request, list, put, enable }
}

test('V2 and V3 JSON and PNG cards expose their original scripts without granting permission on import', async (t) => {
  const { store, request, list, put, enable } = setup(t)
  const extensions = {
    regex_scripts: [script, { ...script, disabled: true }, { ...script, placement: [6] }],
    vendor: { enabled: true },
  }
  const original = store.characters.create({ name: 'Rin', greeting: 'raw-1', extensions })
  for (const version of ['2', '3'] as const) {
    const json = exportCard(original, version)
    for (const source of [json, store.images.exportPng(original, undefined, version)]) {
      const imported = await request('characters/import', 'POST', source)
      assert.equal(imported.status, 201)
      const card = (await imported.json()) as Character
      const chat = store.start(1, { actors: [card.id], muted: [] })
      const state = await list(chat)
      const group = state.cards?.[0]
      assert.ok(group)
      assert.equal(group.characterId, card.id)
      assert.deepEqual(
        group.rules.map((r) => r.enabled),
        [false, false, false],
      )
      assert.partialDeepStrictEqual(group.rules[0], { scope: 'both', role: 'both', defaultEnabled: true })
      assert.equal(group.rules[1]?.defaultEnabled, false)
      assert.deepEqual(group.rules[2]?.sources, ['reasoning'])
      assert.equal((await put(chat, state, card.id, [2])).status, 200)
      assert.equal(store.timeline.page(chat)[0]?.displayContent, undefined)
      await enable(chat, card.id)
      assert.equal(store.timeline.page(chat)[0]?.displayContent, 'card-1')
      assert.deepEqual(await (await request(`characters/${card.id}/export`)).json(), json)
    }
  }
})

test('Card grants belong to the chat and exact script revision, including concurrent updates', async (t) => {
  const { store, list, put, enable } = setup(t)
  const actor = store.characters.create({ name: 'Rin', greeting: 'raw-1', extensions: { regex_scripts: [script] } })
  const start = () => store.start(1, { actors: [actor.id], muted: [] })
  const chat = start()
  const other = start()
  const before = await list(chat)
  assert.equal((await put(chat, before, actor.id, [1])).status, 400)
  const writes = await Promise.all([put(chat, before, actor.id, [0]), put(chat, before, actor.id, [0])])
  assert.deepEqual(writes.map((r) => r.status).sort(), [200, 409])
  const active = await list(chat)
  assert.equal(active.revision, before.revision + 1)
  assert.equal(active.cards![0]!.rules[0]!.enabled, true)
  assert.equal(store.timeline.page(other)[0]?.displayContent, undefined)
  store.characters.update(actor.id, { description: 'New description' })
  assert.equal(store.timeline.page(chat)[0]?.displayContent, 'card-1')
  store.characters.update(actor.id, { extensions: { regex_scripts: [{ ...script, replaceString: 'new-$1' }] } })
  const changed = await list(chat)
  assert.notEqual(changed.cards![0]!.fingerprint, active.cards![0]!.fingerprint)
  assert.equal(changed.cards![0]!.rules[0]!.enabled, false)
  assert.equal(store.timeline.page(chat)[0]?.displayContent, undefined)
  assert.equal((await put(chat, active, actor.id, [0])).status, 409)
  await enable(chat, actor.id)
  assert.equal(store.timeline.page(chat)[0]?.displayContent, 'new-1')
  await enable(chat, actor.id, [])
  assert.equal(store.timeline.page(chat)[0]?.displayContent, undefined)
})

test('Card rules follow chat rules for prompt and lore scans, preserving source text and JSONL', async (t) => {
  const { store, enable } = setup(t)
  const actor = store.characters.create({
    name: 'Rin',
    extensions: {
      regex_scripts: [
        { ...script, promptOnly: true, placement: [1], replaceString: 'lighthouse' },
        { ...script, markdownOnly: true, placement: [1], findRegex: '/passcode/g', replaceString: 'masked' },
      ],
    },
  })
  let chat = store.start(1, { actors: [actor.id], muted: [] })
  store.lore.add(1, [{ keys: ['lighthouse'], content: 'LIGHT_ON' }], chat)
  store.regex.change(chat, 0, undefined, {
    name: 'first',
    scope: 'context',
    role: 'user',
    pattern: 'passcode',
    flags: 'g',
    replacement: 'raw-2',
    priority: 100,
    enabled: true,
  })
  await enable(chat, actor.id, [0, 1])
  const preview = new ChatSession(store, chat).preview('compatible/demo', { type: 'ask', text: 'passcode' })
  const text = JSON.stringify(preview.messages)
  assert.match(text, /LIGHT_ON/)
  assert.match(text, /lighthouse/)
  assert.doesNotMatch(text, /passcode|raw-2|masked/)
  chat = store.play.append(chat, { kind: 'player', text: 'passcode' }).cursor
  assert.partialDeepStrictEqual(store.timeline.page(chat)[0], { content: 'passcode', displayContent: 'masked' })
  const jsonl = await new Response(exportHistory(store, chat, 'jsonl')).text()
  assert.match(jsonl, /passcode/)
  assert.doesNotMatch(jsonl, /lighthouse|masked|raw-2/)
})

test('Display depth follows the selected leaf across page boundaries and branch changes', async (t) => {
  const { store, enable } = setup(t)
  const actor = store.characters.create({
    name: 'Rin',
    greeting: 'raw-1',
    extensions: { regex_scripts: [{ ...script, markdownOnly: true, minDepth: 1, maxDepth: 1 }] },
  })
  const start = store.start(1, { actors: [actor.id], muted: [] })
  const middle = store.play.append(start, { kind: 'player', text: 'raw-2' }).cursor
  const tail = store.play.append(middle, { kind: 'player', text: 'raw-3' }).cursor
  await enable(tail, actor.id)
  assert.deepEqual(
    store.timeline.page(tail).map((m) => m.displayContent),
    [undefined, 'card-2', undefined],
  )
  assert.equal(store.timeline.page(tail, tail.leaf!, 1)[0]?.displayContent, 'card-2')
  assert.equal(store.timeline.page(tail, middle.leaf!, 1)[0]?.displayContent, undefined)
  const copy = await store.files.fork(tail)
  assert.equal(store.timeline.page(copy)[1]?.displayContent, 'card-2')
  await enable(copy, actor.id, [])
  assert.equal(store.timeline.page(copy)[1]?.displayContent, undefined)
  const selected = store.switchTo(tail, middle.leaf!).cursor
  assert.deepEqual(
    store.timeline.page(selected).map((m) => m.displayContent),
    ['card-1', undefined],
  )
})

test('A group scopes display by message author and context by the next speaker', async (t) => {
  const { store, enable } = setup(t)
  const actor = (name: string, n: number) =>
    store.characters.create({
      name,
      greeting: `raw-${n}`,
      extensions: { regex_scripts: [{ ...script, replaceString: `${name}-$1` }] },
    })
  const a = actor('Alice', 1)
  const b = actor('Bob', 2)
  const chat = store.start(1, { actors: [a.id, b.id], muted: [] })
  await enable(chat, a.id)
  await enable(chat, b.id)
  assert.deepEqual(
    store.timeline.page(chat).map((m) => m.displayContent),
    ['Alice-1', 'Bob-2'],
  )
  const session = new ChatSession(store, chat)
  const preview = (characterId: string) => {
    const target = session.participants.find((p) => p.characterId === characterId)!.id
    return JSON.stringify(session.preview('compatible/demo', { type: 'ask', text: 'raw-3', target }).messages)
  }
  const first = preview(a.id)
  assert.match(first, /Alice-1/)
  assert.match(first, /raw-2/)
  assert.match(first, /Alice-3/)
  assert.doesNotMatch(first, /Bob-\d|Alice-2/)
  const second = preview(b.id)
  assert.match(second, /raw-1/)
  assert.match(second, /Bob-2/)
  assert.match(second, /Bob-3/)
  assert.doesNotMatch(second, /Alice-\d|Bob-1/)
})
