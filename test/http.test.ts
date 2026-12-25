import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { type TestContext, test } from 'node:test'
import { fauxProvider, fauxAssistantMessage as say } from '@earendil-works/pi-ai'
import type { ChatCursor } from '../src/chats/store.ts'
import { ChatStore } from '../src/chats/store.ts'
import { models } from '../src/providers/models.ts'
import type { Progress, Update } from '../src/runtime/generations.ts'
import { createApp } from '../src/server/app.ts'

function setup(t: TestContext, password?: string) {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  const service = createApp(store, { password })
  const original = models.getProvider('deepseek')
  const fake = fauxProvider({ provider: 'deepseek', models: [{ id: 'test' }] })
  models.setProvider(fake.provider)
  const old = process.env.DEEPSEEK_API_KEY
  process.env.DEEPSEEK_API_KEY = 'test-key-api'
  store.preferences.update({ model: 'deepseek/test' })
  t.after(async () => {
    await service.close()
    if (original) models.setProvider(original)
    if (old !== undefined) process.env.DEEPSEEK_API_KEY = old
    else delete process.env.DEEPSEEK_API_KEY
  })
  async function request(path: string, method = 'GET', body?: unknown, headers?: Record<string, string>) {
    return service.app.request(`http://localhost/api${path}`, {
      method,
      headers: { 'content-type': 'application/json', 'x-nobot': '1', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  }
  const post = async (path: string, body?: unknown) => {
    const response = await request(path, 'POST', body)
    const data = await response.json()
    assert.ok(response.ok, `POST ${path} returned HTTP ${response.status}.`)
    return data
  }
  return { store, service, request, post, fake }
}

test('The API enforces origin and remote login checks and keeps credentials out of settings', async (t) => {
  const { request } = setup(t, 'safe')
  assert.equal((await request('/health')).status, 200)
  assert.equal((await request('/bootstrap')).status, 401)
  assert.equal((await request('/access', 'POST', { password: 'wrong' })).status, 401)
  const login = await request('/access', 'POST', { password: 'safe' })
  const cookie = login.headers.get('set-cookie')!.split(';')[0]!
  const res = await request('/providers', 'GET', undefined, { cookie })
  assert.equal(res.status, 200)
  assert.ok(!(await res.text()).includes('test-key-api'))
  assert.equal(
    (await request('/bootstrap', 'GET', undefined, { cookie, origin: 'https://elsewhere.invalid' })).status,
    403,
  )
  assert.equal((await request('/access', 'DELETE', undefined, { cookie })).status, 200)
  assert.equal((await request('/bootstrap', 'GET', undefined, { cookie })).status, 401)
})

test('Settings use one strict schema and partial updates preserve model and persona choices', async (t) => {
  const db = new DatabaseSync(':memory:')
  const store = new ChatStore(db)
  const service = createApp(store)
  t.after(() => service.close())
  const persona = store.characters.create({ name: '阿月' })
  const fields = { model: 'compatible/example', language: 'en', historyLimit: 40, defaultPersona: persona.id }
  const settings = 'http://localhost/api/app-settings'
  const expected = { ...fields, temperature: null, maxTokens: null, thinking: 'off' }
  const patch = (body: unknown) =>
    service.app.request(settings, {
      method: 'PATCH',
      headers: { 'x-nobot': '1', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  assert.deepEqual(await (await patch(fields)).json(), expected)
  assert.deepEqual(await (await service.app.request(settings)).json(), expected)
  assert.equal((await patch({ unknown: true })).status, 400)
  assert.deepEqual(await (await patch({ historyLimit: 64 })).json(), { ...expected, historyLimit: 64 })
  assert.deepEqual(store.preferences.read(), { ...expected, historyLimit: 64 })
})

test('Group chats support SSE reconnection and lore updates while enforcing branch and revision rules', async (t) => {
  const { store, request, post, fake } = setup(t)
  const actors = ['甲', '乙', '丙'].map((name) => store.characters.create({ name, greeting: '你好。' }).id)
  const world = (await post('/worlds', { name: '测试世界', description: '', worldTime: null, actors })) as {
    id: number
  }
  const chat = (await post(`/worlds/${world.id}/chats`, {
    roster: { actors, muted: [] },
    options: {},
    greeting: 0,
  })) as ChatCursor
  const root = `/worlds/${chat.worldId}/chats/${chat.id}`
  assert.equal(store.timeline.list(chat.worldId)[0]?.actors.length, 3)
  assert.equal(store.timeline.page(chat).length, 1)
  assert.equal((await request(`${root}/branches`)).status, 400)
  fake.setResponses([
    (ctx) => {
      assert.ok(!ctx.messages.some((m) => m.role === 'system' && m.toolsAdded?.length))
      return say('收到消息。')
    },
  ])
  const run = (await post(`${root}/runs`, {
    operation: { type: 'ask', text: '你好' },
    revision: chat.revision,
  })) as Progress
  const path = `${root}/runs/${run.id}`
  const response = await request(`${path}/events`)
  assert.equal(response.status, 200)
  const stream = await response.text()
  const last = stream
    .split('\n')
    .filter((s) => s.startsWith('data:'))
    .at(-1)!
  const update = JSON.parse(last.slice(5)) as Update
  assert.equal(update.type, 'snapshot')
  assert.equal(update.value.phase, 'completed')
  assert.equal(update.value.saved, true)
  const reopen = await request(`${path}/events`)
  assert.match(await reopen.text(), /收到消息/)
  const page = store.timeline.page(store.cursor(chat.id, chat.worldId))
  assert.equal(page.length, 3)
  assert.deepEqual(page.at(-1)!.info?.tools, [])
  assert.equal((await request(root, 'PATCH', { revision: chat.revision, options: { title: '旧写入' } })).status, 409)
  const lore = await post(`/worlds/${chat.worldId}/lore`, {
    chat: chat.id,
    entry: { constant: true, content: '明天放假' },
  })
  assert.deepEqual(lore, { count: 1 })
  assert.ok(store.lore.list(chat.worldId, chat).some((entry) => entry.content === '明天放假'))
})

test('Each chat allows one active job and cancellation preserves history', async (t) => {
  const { store, service, request, post, fake } = setup(t)
  const actor = store.characters.create({ name: '甲', greeting: '你好。' })
  const chat = (await post('/worlds/1/chats', { roster: { actors: [actor.id], muted: [] }, options: {} })) as ChatCursor
  const root = `/worlds/1/chats/${chat.id}`
  let release!: () => void
  const paused = new Promise<void>((resolve) => {
    release = resolve
  })
  fake.setResponses([
    async () => {
      await paused
      return say('停止后不应出现')
    },
  ])
  const body = { operation: { type: 'ask', text: '准备好了吗' }, revision: chat.revision }
  const run = (await post(`${root}/runs`, body)) as Progress
  const job = service.jobs.find(chat, run.id)!
  try {
    assert.equal((await request(`${root}/runs`, 'POST', body)).status, 409)
    assert.equal((await request(`${root}/runs/${run.id}`, 'DELETE')).status, 200)
  } finally {
    release()
  }
  await job.finished
  assert.equal(job.state.phase, 'cancelled')
  assert.equal(store.timeline.page(store.cursor(chat.id)).length, 1)
  assert.equal(store.cursor(chat.id).revision, chat.revision)
})

test('PNG and JSON cards preserve lorebooks while avatar images omit card metadata', async (t) => {
  const { store } = setup(t)
  const alice = store.characters.create({
    name: '风',
    greeting: '你好',
    characterBook: { entries: [] },
  })
  const image = store.images.exportPng(alice)
  const card = store.images.import(image)
  assert.equal(card.name, alice.name)
  assert.deepEqual(card.characterBook, { entries: [], extensions: {} })
  assert.deepEqual(card.characterBook, alice.characterBook)
  assert.deepEqual(card.extensions, alice.extensions)
  const clean = store.images.get(card.avatar!.split('/').at(-1)!)
  assert.ok(!clean.body.includes('chara'))
  assert.throws(() => store.images.import(clean.body), { code: 'CARD_DATA_MISSING' })
})

test('One card can start multiple chats and deleted chat IDs are never reused', async (t) => {
  const { store, post } = setup(t)
  const actor = store.characters.create({ name: '甲' })
  const start = async () =>
    (await post('/worlds/1/chats', { roster: { actors: [actor.id], muted: [] }, options: {} })) as ChatCursor
  const one = await start()
  const two = await start()
  assert.notEqual(one.id, two.id)
  assert.equal(store.characters.list().length, 1)
  store.remove(two)
  const three = await start()
  assert.ok(three.id > two.id)
})
test('Map navigation, world details, and session recovery share the same chat selection', async (t) => {
  const { store, request, post } = setup(t)
  const world = store.worlds.create('大陆')
  const base = `/worlds/${world.id}`
  const create = async (name: string, x: number) =>
    (await post(`${base}/chats`, {
      roster: { actors: [], muted: [] },
      options: { title: name },
      location: { name, x, y: 50, description: '海边' },
    })) as ChatCursor
  const a = await create('City A', 35)
  const b = await create('City B', 75)
  const atlas = (await (await request(`${base}/atlas`)).json()) as ReturnType<typeof store.atlas.view>
  assert.equal(atlas.current, b.id)
  assert.deepEqual(Object.keys(atlas).sort(), ['current', 'image', 'items', 'locations'])
  const marker = atlas.locations.find((p) => p.name === 'City A')!
  assert.deepEqual(marker, { chatId: a.id, name: 'City A', x: 35, y: 50, description: '海边', revision: 1 })
  async function checkSelection(id: number | null) {
    const detail = (await (await request(base)).json()) as { atlas: typeof atlas; selectedChatId: number | null }
    const map = (await (await request(`${base}/atlas`)).json()) as typeof atlas
    const resumed = (await (await request('/resume')).json()) as { chat: { cursor: ChatCursor } | null }
    assert.equal(detail.selectedChatId, id)
    assert.equal(detail.atlas.current, id)
    assert.equal(map.current, id)
    assert.equal(resumed.chat?.cursor.id ?? null, id)
  }
  await post(`${base}/select`, { chat: marker.chatId })
  await checkSelection(a.id)
  await post('/worlds/1/select', {})
  await post(`${base}/select`, {})
  await checkSelection(a.id)
  await post(`${base}/select`, { chat: null })
  await checkSelection(null)
})

test('Prompt presets support imports, selection, revision checks, offline previews, and per-job reports', async (t) => {
  const { store, request, post, fake, service } = setup(t)
  const root = '/prompt-presets'
  const catalogue = (await (await request(root)).json()) as { id: string }[]
  assert.deepEqual(
    catalogue.map((x) => x.id),
    ['tavern', 'world'],
  )
  const imported = (await post(`${root}/import`, {
    name: '晚风',
    source: {
      prompts: [{ identifier: 'main', content: 'A calm scene for {{char}} in {{world}}.' }],
      prompt_order: [
        {
          character_id: 100001,
          order: [
            { identifier: 'main', enabled: true },
            { identifier: 'worldInfoAfter', enabled: true },
            { identifier: 'chatHistory', enabled: true },
          ],
        },
      ],
    },
  })) as ReturnType<typeof store.prompts.get>
  const route = `${root}/${imported.id}`
  const edited = { ...imported.preset, name: '晚风 2' }
  assert.equal((await request(route, 'PUT', { revision: 1, preset: edited })).status, 200)
  assert.equal((await request(route, 'PUT', { revision: 1, preset: edited })).status, 409)
  assert.equal((await request(route, 'PUT', { revision: 2, preset: { ...edited, order: [] } })).status, 400)
  const world = store.worlds.create('雨港')
  const base = `/worlds/${world.id}`
  assert.equal(
    (await request(`${base}/prompt-preset`, 'PUT', { preset: imported.id, updatedAt: world.updatedAt })).status,
    200,
  )
  assert.equal(
    (await request(`${base}/prompt-preset`, 'PUT', { preset: null, updatedAt: world.updatedAt })).status,
    409,
  )
  const a = store.characters.create({ name: '清泉' })
  store.cast.add(world.id, a.id)
  store.lore.add(world.id, [{ constant: true, position: 'after', characterIds: [a.id], content: '私人约定' }])
  const cursor = store.start(world.id, { actors: [a.id], player: null, muted: [] })
  const path = `${base}/chats/${cursor.id}`
  const op = { revision: cursor.revision, operation: { type: 'ask', text: '等雨停' } }
  delete process.env.DEEPSEEK_API_KEY
  const preview = await post(`${path}/prompt-preview`, op)
  const raw = JSON.stringify(preview)
  assert.match(raw, /A calm scene for 清泉 in 雨港/)
  assert.match(raw, /私人约定/)
  assert.doesNotMatch(raw, /test-key-api/)
  assert.equal(fake.state.callCount, 0)
  assert.equal(store.timeline.page(cursor).length, 0)
  assert.equal((await request(`${path}/prompt-preview`, 'POST', { ...op, revision: 999 })).status, 409)
  process.env.DEEPSEEK_API_KEY = 'test-key-api'
  fake.setResponses([say('雨停了。')])
  const job = (await post(`${path}/runs`, op)) as Progress
  await service.jobs.find(cursor, job.id)!.finished
  const report = await request(`${path}/runs/${job.id}/prompts`)
  assert.equal(report.status, 200)
  const json = await report.text()
  assert.match(json, /"id":"lore"/)
  assert.doesNotMatch(json, /私人约定|test-key-api|等雨停/)
  assert.equal((await request(route, 'DELETE', { revision: 2 })).status, 409)
  const updated = store.worlds.get(world.id).updatedAt
  const next = store.cursor(cursor.id, world.id)
  const change = await request(path, 'PATCH', {
    revision: next.revision,
    options: {
      authorNote: { text: 'Check the rain.', depth: 0 },
      promptPreset: imported.id,
    },
  })
  assert.equal(change.status, 200)
  await request(`${base}/prompt-preset`, 'PUT', { preset: null, updatedAt: updated })
  assert.equal((await request(route, 'DELETE', { revision: 2 })).status, 409)
  const bound = store.cursor(cursor.id, world.id)
  assert.match(
    JSON.stringify(await post(`${path}/prompt-preview`, { ...op, revision: bound.revision })),
    /Check the rain/,
  )
  store.configure(bound, { promptPreset: null })
  assert.equal((await request(route, 'DELETE', { revision: 2 })).status, 200)
})
test('V2 PNG export preserves distinct lorebook and extension fields in a single card definition', async (t) => {
  const { request, post, service, store } = setup(t)
  const envelope = {
    spec: 'chara_card_v2',
    spec_version: '2.0',
    data: {
      name: '安',
      description: '送信人',
      personality: '安静',
      scenario: '第五码头',
      first_mes: '晚上好，<USER>。',
      alternate_greetings: ['{{char}} 点点头。'],
      mes_example: '<START>\n<USER>: 嗨\n<BOT>: 好久不见',
      system_prompt: 'Act as {{char}}.',
      post_history_instructions: 'Use short lines.',
      tags: ['海边'],
      creator: '宋',
      creator_notes: '仅供作者',
      character_version: '2.4',
      character_book: {
        name: '港口',
        extensions: { editor: { fold: true } },
        token_budget: 48,
        entries: [
          { id: 7, keys: ['信'], content: '海鸥', enabled: true, insertion_order: 2, extensions: { x: [1, 2] } },
        ],
      },
      extensions: { talkativeness: 0, vendor: { color: 9 }, character_book: { name: '另一份资料' } },
    },
  }
  const path = '/characters/import'
  const imported = (await post(path, { ...envelope, name: '顶层的旧名字' })) as { id: string; updatedAt: number }
  const base = `/characters/${imported.id}`
  const json = async () => (await request(`${base}/export`)).json()
  assert.deepEqual(await json(), envelope)
  const patch = { name: '阿安', extensions: { another: { language: 'zh' } } }
  const changed = await request(base, 'PATCH', { updatedAt: imported.updatedAt, patch })
  assert.equal(changed.status, 200)
  const expected = {
    ...envelope,
    data: { ...envelope.data, ...patch, extensions: { ...envelope.data.extensions, ...patch.extensions } },
  }
  assert.deepEqual(await json(), expected)
  const png = await request(`${base}/png`, 'POST')
  assert.equal(png.status, 200)
  const bytes = Buffer.from(await png.arrayBuffer())
  assert.equal(bytes.includes('tEXtccv3'), false)
  const chunk = bytes.indexOf('tEXtchara\0')
  assert.ok(chunk > 8)
  const value = bytes.toString('ascii', chunk + 10, chunk + 4 + bytes.readUInt32BE(chunk - 4))
  assert.deepEqual(JSON.parse(Buffer.from(value, 'base64').toString()), expected)
  const reimport = await service.app.request('http://localhost/api/characters/import', {
    method: 'POST',
    body: new Uint8Array(bytes),
    headers: { 'content-type': 'image/png', 'x-nobot': '1' },
  })
  assert.equal(reimport.status, 201)
  const copy = (await reimport.json()) as { id: string; avatar: string }
  assert.deepEqual(await (await request(`/characters/${copy.id}/export`)).json(), expected)
  assert.ok(!store.images.get(copy.avatar.split('/').at(-1)!).body.includes('chara'))
  for (const bad of [
    { ...envelope, spec_version: '3.0' },
    { ...envelope, data: null },
    { ...envelope, data: { name: '安', character_book: { entries: 'invalid' } } },
  ]) {
    assert.equal((await request(path, 'POST', bad)).status, 400)
  }
  assert.equal(store.characters.list().length, 2)
})

test('New chats select the first available greeting and respect explicit silence and imported history', async (t) => {
  const { post, store, request, fake } = setup(t)
  const player = store.characters.create({ name: '舟' })
  const ai = store.characters.create({
    name: '安',
    greeting: ' <CHAR> 对 <USER> 挥手。 ',
    alternateGreetings: ['{{user}}，请进。', '{{char}} 推开窗。'],
  })
  const root = '/worlds/1/chats'
  const body = { roster: { player: player.id, actors: [ai.id], muted: [] }, options: {} }
  const start = async (options: object = {}) => (await post(root, { ...body, ...options })) as ChatCursor
  const first = await start()
  assert.equal(store.history(first)[0]?.content, '安 对 舟 挥手。')
  assert.equal(store.greetings(first).lines.length, 3)
  const alt = store.chooseGreeting(first, 2)
  assert.equal(store.history(alt)[0]?.content, '安 推开窗。')
  assert.equal(store.chooseGreeting(alt, 0).leaf, first.leaf)
  assert.equal(store.history(await start({ greeting: 1 }))[0]?.content, '舟，请进。')
  assert.equal((await start({ greeting: null })).leaf, null)
  store.characters.update(ai.id, { greeting: ' ' })
  const next = await start()
  assert.deepEqual(store.greetings(next).lines, [
    { index: 0, text: '舟，请进。' },
    { index: 1, text: '安 推开窗。' },
  ])
  assert.equal(store.history(next)[0]?.content, '舟，请进。')
  const old = await start({ history: JSON.stringify({ name: '安', is_user: false, mes: '原剧情' }) })
  assert.deepEqual(
    store.history(old).map((m) => m.content),
    ['原剧情'],
  )
  assert.equal((await request(root, 'POST', { ...body, greeting: 2 })).status, 400)
  assert.equal(store.resume()?.cursor.id, old.id)
  assert.equal(fake.state.callCount, 0)
})

test('Jobs and SSE snapshots omit the raw input, filtered output and private draft hints', async (t) => {
  const { store, request, post, fake } = setup(t)
  const actor = store.characters.create({ name: 'Kai' })
  const player = store.characters.create({ name: 'Lee' })
  const chat = store.start(1, { actors: [actor.id], player: player.id, muted: [] })
  const root = `/worlds/1/chats/${chat.id}`
  store.hooks.addAsyncPrompt('note', async () => ({ text: 'included in preview' }))
  store.hooks.transformInput(() => 'allowed input')
  store.hooks.transformReply(() => 'allowed output')
  const ask = { type: 'ask', text: 'sensitive input' }
  const view = await post(`${root}/prompt-preview`, { revision: chat.revision, operation: ask })
  assert.match(JSON.stringify(view), /included in preview/)
  assert.doesNotMatch(JSON.stringify(view), /sensitive/)
  fake.setResponses([say('sensitive model reply'), say('draft text')])
  for (const operation of [ask, { type: 'impersonate', hint: 'sensitive hint' }]) {
    const revision = store.cursor(chat.id, 1).revision
    const job = (await post(`${root}/runs`, { revision, operation })) as Progress
    const path = `${root}/runs/${job.id}`
    assert.deepEqual(job.operation, { type: operation.type })
    const events = await (await request(`${path}/events`)).text()
    const replay = await (await request(`${path}/events`)).text()
    const state = await (await request(path)).text()
    assert.doesNotMatch(JSON.stringify(job) + events + replay + state, /sensitive/)
    assert.match(replay, operation.type === 'ask' ? /allowed output/ : /draft text/)
    assert.match(state, /completed/)
  }
  assert.deepEqual(
    store.history(store.cursor(chat.id, 1)).map((row) => row.content),
    ['allowed input', 'allowed output'],
  )
})
