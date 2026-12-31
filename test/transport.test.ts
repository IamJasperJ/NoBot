import './setup.ts'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import type { ProviderAuthInteraction } from '@earendil-works/pi-ai'
import { localReply } from '../src/chats/message.ts'
import { ChatStore } from '../src/chats/store.ts'
import { exportHistory, readChatFile, readHistory } from '../src/play/exchange.ts'

test('JSONL preserves visible dialogue and metadata without restoring tools or external instructions', async (t) => {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  t.after(() => store.close())
  const card = store.characters.create({ name: '星' })
  const roster = { actors: [card.id], player: null, muted: [] }
  const chat = store.start(1, roster, { title: '试验' }, '初次见面')
  const actor = store.participants.list(chat)[0]!
  const first = store.saveRound(
    chat,
    { role: 'user', content: '第一行\n第二行', timestamp: 1 },
    [{ speaker: actor, steps: [localReply('旧路线', 2)] }],
    1,
  )
  const next = store.saveRound(
    first,
    undefined,
    [{ speaker: actor, steps: [localReply('新路线', 3)] }],
    1,
    undefined,
    store.questionFor(first, first.leaf!),
  )
  const text = await new Response(exportHistory(store, next, 'jsonl')).text()
  assert.ok(!text.includes('旧路线'))
  assert.ok(!text.includes('transcript'))
  const read = readHistory(`${text}\n{"is_system":true,"mes":"隐藏"}`)
  const imported = store.start(1, roster, {}, undefined, read)
  const items = store.timeline.page(imported)
  assert.deepEqual(
    items.map((m) => m.content),
    ['初次见面', '第一行\n第二行', '新路线'],
  )
  assert.equal(items[2]?.createdAt, 3)
  assert.equal(items[2]?.speakerName, '星')
  assert.notEqual(items[2]?.speakerId, actor.id)
  assert.equal(store.transcript(imported).length, 3)
  assert.throws(() => readHistory('{"role":"system","content":"bad"}'))
  assert.throws(() => readHistory('{"role":"toolResult"}'))
  assert.throws(() => readHistory('bad json'))
  assert.match(await new Response(exportHistory(store, next, 'text')).text(), /第一行\n第二行/)
})

test('Hidden dialogue retains its author and swipes without exposing notes or system records', async (t) => {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  t.after(() => store.close())
  const actor = store.characters.create({ name: 'Guide' })
  const roster = { actors: [actor.id], muted: [] }
  const history = [
    { is_user: true, name: 'Me', mes: 'Hello' },
    { is_user: false, is_system: true, name: 'SillyTavern System', mes: 'ignore notice' },
    { is_user: false, is_system: true, name: 'Note', mes: 'ignore note', extra: { type: 'comment' } },
    { is_user: false, is_system: true, name: 'Guide', mes: '', extra: { tool_invocations: [{ id: 'ignore tools' }] } },
    { is_system: true, mes: 'ambiguous' },
    {
      is_user: false,
      is_system: true,
      name: 'Guide',
      mes: 'Secret {{char}}',
      swipes: ['Earlier secret', 'Secret {{char}}'],
      swipe_id: 1,
      timestamp: 8,
    },
    { is_user: true, is_system: true, name: 'Me', mes: 'Secret question' },
    { is_user: false, is_system: false, name: 'System', mes: 'Dusk', extra: { type: 'narrator' } },
    { is_user: false, name: 'Guide', mes: 'Public' },
  ]
    .map((row) => JSON.stringify(row))
    .join('\n')
  const start = await store.files.create(1, { history, roster, options: {} })
  assert.deepEqual(start.importReport, { excluded: 2, system: 3, ambiguous: 1 })
  const chat = store.play.append(start, { kind: 'comment', text: 'private' }).cursor
  const page = store.timeline.page(chat)
  assert.deepEqual(
    page.map((m) => m.excluded),
    [false, true, true, false, false, true],
  )
  assert.equal(page[3]?.kind, 'narrator')
  assert.partialDeepStrictEqual(page[1], {
    content: 'Secret {{char}}',
    displayContent: 'Secret Guide',
    createdAt: 8,
    speakerName: 'Guide',
  })
  assert.doesNotMatch(JSON.stringify(store.transcript(chat)), /secret|ignore|ambiguous|private/i)
  assert.doesNotMatch(
    JSON.stringify(store.timeline.pluginHistory(chat, 256, undefined, { swipes: true })),
    /secret|ignore|ambiguous|private/i,
  )
  assert.throws(() => store.timeline.actionMessage(chat, page[1]!.id), { code: 'MESSAGE_NOT_FOUND' })
  assert.doesNotMatch(await new Response(exportHistory(store, chat, 'jsonl', true)).text(), /secret|private/i)
  assert.doesNotMatch(await new Response(exportHistory(store, chat, 'text', true, true)).text(), /secret|private/i)
  const exported = await new Response(exportHistory(store, chat, 'jsonl', true, true)).text()
  assert.doesNotMatch(exported, /ignore|ambiguous|private/i)
  const row = JSON.parse(exported.split('\n')[2]!)
  assert.partialDeepStrictEqual(row, { is_system: true, swipe_id: 1, swipes: ['Earlier secret', 'Secret {{char}}'] })
  const copy = await store.files.create(1, { history: exported, roster, options: {} })
  assert.deepEqual(copy.importReport, { excluded: 2, system: 0, ambiguous: 0 })
  const hidden = store.timeline.page(copy)[1]!
  const alternative = store.alternatives(copy, hidden.id)[0]!
  const other = store.switchTo(copy, alternative.id, false).cursor
  assert.partialDeepStrictEqual(store.timeline.page(other).at(-1), { content: 'Earlier secret', excluded: true })
  assert.doesNotMatch(JSON.stringify(store.transcript(other)), /secret/i)
  const revealed = store.play.visibility(other, alternative.id, false)
  assert.match(JSON.stringify(store.transcript(revealed)), /Earlier secret/)
  assert.doesNotMatch(await new Response(exportHistory(store, revealed, 'jsonl', true, true)).text(), /Secret Guide/)
})

test('Legacy ST dates preserve milliseconds and the selected swipe supplies a missing floor date', () => {
  const times = [
    '2024-07-12@01h31m37s123ms',
    '2024-7-12@1h31m37s',
    '2024-6-5 @14h 56m 50s 6ms',
    '1720747897000',
    'June 19, 2023 2:20pm',
  ]
  const row = {
    name: 'Guide',
    is_user: false,
    is_system: true,
    mes: 'selected',
    swipe_id: 2,
    swipes: times.map((_, i) => `choice ${i}`),
    swipe_info: times.map((send_date) => ({ send_date })),
  }
  const { messages, report } = readChatFile(JSON.stringify(row))
  const expected = [
    Date.UTC(2024, 6, 12, 1, 31, 37, 123),
    Date.UTC(2024, 6, 12, 1, 31, 37),
    Date.UTC(2024, 5, 5, 14, 56, 50, 6),
    1720747897000,
    new Date(2023, 5, 19, 14, 20).getTime(),
  ]
  assert.equal(report.invalidDates, undefined)
  assert.equal(messages[0]?.timestamp, expected[2])
  const single = readChatFile(JSON.stringify(row), false).messages[0]!
  assert.equal(single.timestamp, expected[2])
  assert.equal(single.swipes, undefined)
  assert.deepEqual(
    messages[0]?.swipes?.items.map((s) => s.timestamp),
    expected,
  )
  const invalid = readChatFile(JSON.stringify({ ...row, send_date: '2024-2-31@12h00m00s' }))
  assert.equal(invalid.report.invalidDates, 1)
  assert.equal(invalid.messages[0]?.timestamp, expected[2])
})

test('Explicit roles survive reserved speaker names and distinguish slash responses from actual comments', async (t) => {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  t.after(() => store.close())
  const names = ['System', 'Note', 'SillyTavern System']
  const roster = { actors: [], muted: [] }
  const chat = store.start(
    1,
    roster,
    {},
    undefined,
    names.map((name, i) => ({
      role: 'assistant' as const,
      name,
      text: `Hidden ${i}`,
      timestamp: i + 1,
      excluded: true,
    })),
  )
  const file = await new Response(exportHistory(store, chat, 'jsonl', true, true)).text()
  const lines = [
    { is_user: false, name: 'Note', is_system: false, extra: { type: 'comment' }, mes: 'private comment' },
    {
      is_user: false,
      name: 'Guide',
      is_system: true,
      is_name: true,
      extra: { type: 'comment' },
      mes: 'hidden slash reply',
    },
    {
      is_user: false,
      name: 'Guide',
      is_system: false,
      is_name: true,
      extra: { type: 'comment' },
      mes: 'public slash reply',
    },
  ]
  const restored = await store.files.create(1, {
    roster,
    options: {},
    history: file + lines.map((row) => JSON.stringify(row)).join('\n'),
  })
  assert.deepEqual(restored.importReport, { excluded: 4, system: 1, ambiguous: 0 })
  assert.deepEqual(
    store.timeline.page(restored).map((m) => m.speakerName),
    [...names, 'Guide', 'Guide'],
  )
  assert.deepEqual(
    store.timeline.pluginHistory(restored, 100).messages.map((m) => m.text),
    ['public slash reply'],
  )
})

test('Pi device login clears codes on completion or cancellation and preserves API settings', async (t) => {
  const { createWorkspace } = await import('../src/server/workspace.ts')
  const { models, saveKey, providerConfig, listProviders } = await import('../src/providers/models.ts')
  const service = createWorkspace(new ChatStore(new DatabaseSync(':memory:')))
  t.after(() => service.close())
  const provider = models.getProvider('openai-codex')!.auth.oauth!
  let complete!: () => void
  t.mock.method(provider, 'login', async (flow: ProviderAuthInteraction) => {
    await flow.notify({
      type: 'device_code',
      verificationUri: 'https://example.invalid/authorize',
      userCode: 'sample-code',
    })
    await new Promise<void>((resolve, reject) => {
      complete = resolve
      flow.signal?.addEventListener('abort', () => reject(new Error('Login aborted.')), { once: true })
    })
    return { type: 'oauth', access: 'opaque-access', refresh: 'opaque-refresh', expires: Date.now() + 3600000 }
  })
  const login = async () => {
    const response = await service.app.request('http://localhost/api/login', {
      method: 'POST',
      headers: { 'x-nobot': '1', 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'openai-codex' }),
    })
    assert.equal(response.status, 202)
    const result = (await response.json()) as { id: string }
    await tick()
    return result.id
  }
  const first = await login()
  assert.equal(service.auth.get(first)?.code, 'sample-code')
  await service.auth.stop(first)
  assert.equal(service.auth.get(first)?.status, 'cancelled')
  assert.equal(service.auth.get(first)?.code, undefined)
  await saveKey('compatible', { apiKey: 'local-key', baseUrl: 'http://127.0.0.1:3000/v1/' })
  const id = await login()
  complete()
  for (let i = 0; i < 50 && service.auth.get(id)?.status === 'waiting'; i++) await tick()
  const state = service.auth.get(id)
  assert.equal(state?.status, 'success')
  assert.equal(state?.url, undefined)
  assert.equal(state?.code, undefined)
  const providers = await listProviders()
  assert.equal(providers.find((p) => p.id === 'openai-codex')?.oauth, true)
  assert.ok(!JSON.stringify(providers).match(/opaque-|local-key/))
  assert.equal((await providerConfig('compatible')).apiKey, 'local-key')
  assert.equal((await providerConfig('compatible')).baseUrl, 'http://127.0.0.1:3000/v1')
  const { databasePath } = await import('../src/storage/database.ts')
  // Simulate a token refresh in another process. The lock can only be released on the next event loop tick.
  const peer = new DatabaseSync(databasePath('auth'))
  peer.exec('BEGIN IMMEDIATE')
  const release = tick().then(() => {
    peer.exec('ROLLBACK')
    peer.close()
  })
  await Promise.all([saveKey('compatible'), release])
  await service.auth.logout('openai-codex')
  assert.equal((await providerConfig('openai-codex')).oauth, false)
})

test('Tavern JSONL preserves the selected swipe, visible alternatives, and timestamps on request', async (t) => {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  t.after(() => store.close())
  const card = store.characters.create({ name: 'Ada' })
  const roster = { actors: [card.id], muted: [] }
  const input = [
    { user_name: 'Me', character_name: 'Ada' },
    { is_user: true, mes: 'hello', name: 'Me', send_date: 10 },
    {
      is_user: false,
      mes: 'edited choice',
      name: 'Ada',
      swipe_id: 1,
      swipes: ['first', 'old choice', 'last', ''],
      timestamp: 20,
      swipe_info: [{ send_date: 19 }, { send_date: 20 }, { send_date: 21, extra: { reasoning: 'do not export' } }],
    },
    { is_user: true, mes: 'continue', name: 'Me', send_date: 30 },
  ]
    .map((s) => JSON.stringify(s))
    .join('\n')
  const events: string[] = []
  store.hooks.on('message.saved', (e) => events.push(e.text))
  const chat = store.start(1, roster, {}, undefined, readHistory(input))
  assert.deepEqual(events, [])
  const selected = store.timeline.page(chat)[1]!
  assert.equal(selected.content, 'edited choice')
  const choices = store.alternatives(chat, selected.id)
  assert.deepEqual(
    choices.map((c) => c.preview),
    ['first', 'edited choice', 'last'],
  )
  assert.deepEqual(
    choices.map((c) => c.hasContinuation),
    [false, true, false],
  )
  assert.deepEqual(
    choices.map((c) => c.createdAt),
    [19, 20, 21],
  )
  const plain = await new Response(exportHistory(store, chat, 'jsonl')).text()
  assert.doesNotMatch(plain, /swipe|do not export|first|last/)
  const withChoices = await new Response(exportHistory(store, chat, 'jsonl', true)).text()
  const row = JSON.parse(withChoices.split('\n')[2]!)
  assert.equal(row.swipe_id, 1)
  assert.deepEqual(row.swipes, ['first', 'edited choice', 'last'])
  assert.doesNotMatch(withChoices, /old choice|do not export|transcript|toolCall/)
  const roundTrip = store.start(1, roster, {}, undefined, readHistory(withChoices))
  const restored = store.timeline.page(roundTrip)[1]!
  assert.deepEqual(
    store.alternatives(roundTrip, restored.id).map((c) => c.createdAt),
    [19, 20, 21],
  )
  const visibleOnly = store.start(1, roster, {}, undefined, readHistory(withChoices, false))
  assert.equal(store.branches(visibleOnly).length, 1)
  const hidden = store.play.visibility(chat, choices[0]!.id, true)
  const visible = await new Response(exportHistory(store, hidden, 'jsonl', true)).text()
  const active = JSON.parse(visible.split('\n')[2]!)
  assert.equal(active.swipe_id, 0)
  assert.deepEqual(active.swipes, ['edited choice', 'last'])
  assert.equal(store.switchTo(roundTrip, restored.id, false).cursor.leaf, restored.id)
})

test('Swipe import rejects malformed selections and never creates branches in a linear world', async (t) => {
  const { createWorkspace } = await import('../src/server/workspace.ts')
  const store = new ChatStore(new DatabaseSync(':memory:'))
  const service = createWorkspace(store)
  t.after(() => service.close())
  const world = store.worlds.create('World')
  const line = { mes: 'chosen', name: 'A', is_user: false, swipes: ['chosen', 'alternate'], swipe_id: 0 }
  const source = JSON.stringify(line)
  assert.throws(() => readHistory(JSON.stringify({ ...line, swipe_id: 3 })), { code: 'INVALID_CHAT_FORMAT' })
  const send = async (worldId: number, swipes?: boolean) =>
    service.app.request(`http://localhost/api/worlds/${worldId}/chats`, {
      method: 'POST',
      headers: { 'x-nobot': '1', 'content-type': 'application/json' },
      body: JSON.stringify({ roster: { actors: [], muted: [] }, options: {}, history: source, swipes }),
    })
  assert.equal((await send(world.id, true)).status, 400)
  assert.equal(store.timeline.list(world.id).length, 0)
  const linear = await send(world.id)
  assert.equal(linear.status, 201)
  const hit = store.timeline.list(world.id)[0]!
  const cursor = store.cursor(hit.id, world.id)
  assert.equal(store.timeline.page(cursor)[0]?.content, 'chosen')
  const tavern = await send(1)
  assert.equal(tavern.status, 201)
  const chat = (await tavern.json()) as { id: number }
  const endpoint = `http://localhost/api/worlds/1/chats/${chat.id}/export`
  assert.doesNotMatch(await (await service.app.request(endpoint)).text(), /alternate/)
  assert.match(await (await service.app.request(`${endpoint}?swipes=true`)).text(), /alternate/)
  assert.doesNotMatch(await (await service.app.request(`${endpoint}?format=text&swipes=true`)).text(), /alternate/)
})

test('Bulk JSONL import commits once, suppresses playback and rolls back invalid batches', async (t) => {
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = mkdtempSync(join(tmpdir(), 'nobot-bulk-'))
  const db = new DatabaseSync(join(dir, 'db.sqlite'))
  const store = new ChatStore(db)
  t.after(async () => {
    await store.files.drain()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const history = Array.from({ length: 2000 }, (_, i) =>
    JSON.stringify({ is_user: true, mes: `Player message ${i}` }),
  ).join('\n')
  const roster = { actors: [], muted: [] }
  const events: string[] = []
  store.hooks.on('chat.changed', (event) => events.push(event.change))
  store.hooks.on('message.saved', () => events.push('replayed'))
  const chat = await store.files.create(1, {
    history: `{"is_system":true,"mes":"unknown"}\n{"is_user":true,"is_system":true,"mes":"hidden"}\n${history}`,
    options: {},
    roster,
  })
  assert.deepEqual(chat.importReport, { excluded: 1, system: 0, ambiguous: 1 })
  assert.equal(store.timeline.page(chat).at(-1)?.content, 'Player message 1999')
  assert.equal(store.selectedChatId(1), chat.id)
  assert.deepEqual(events, ['imported'])
  await assert.rejects(store.files.create(1, { history: `${history}\nnot-json`, options: {}, roster }), {
    code: 'INVALID_JSONL',
  })
  assert.equal(store.timeline.list(1).length, 1)
  assert.deepEqual(events, ['imported'])

  const histories = ['A', 'B'].map((letter) => ({ msgs: [{ src: { is_human: true }, text: letter.repeat(35000) }] }))
  const batch = await store.files.create(1, {
    history: JSON.stringify({ histories: { histories } }),
    options: { title: 'Batch' },
    roster,
  })
  assert.equal(batch.importReport?.sessions, 2)
  assert.equal(store.selectedChatId(1), batch.id)
  assert.equal(store.timeline.list(1).length, 3)
  assert.deepEqual(events, ['imported', 'imported', 'imported'])
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
})

test('JSONL restores a valid title without treating external metadata as a local prompt', async (t) => {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  t.after(() => store.close())
  const header = { chat_metadata: { title: 'Imported', scenario: 'private instructions', prompt_preset: 'not-local' } }
  const history = [header, { is_user: true, mes: 'hello' }].map((row) => JSON.stringify(row)).join('\n')
  const roster = { actors: [], muted: [] }
  const first = await store.files.create(1, { roster, history, options: {} })
  assert.equal(store.options(first).title, 'Imported')
  assert.equal(store.options(first).scene, '')
  assert.equal(store.options(first).promptPreset, null)
  const second = await store.files.create(1, { roster, history, options: { title: 'Local name' } })
  assert.equal(store.options(second).title, 'Local name')
})
