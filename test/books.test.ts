import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { type TestContext, test } from 'node:test'
import { fauxProvider } from '@earendil-works/pi-ai'
import { type ChatCursor, ChatStore } from '../src/chats/store.ts'
import { speakerLore } from '../src/lore/candidates.ts'
import { entrySchema } from '../src/lore/store.ts'
import { models } from '../src/providers/models.ts'
import { ChatSession } from '../src/runtime/session.ts'
import { createWorkspace } from '../src/server/workspace.ts'

type Books = ChatStore['books']
type List = ReturnType<Books['list']>
type Page = ReturnType<Books['page']>
type Detail = ReturnType<Books['entry']>
type Created = ReturnType<Books['create']>
type Exported = ReturnType<Books['export']>
type Revision = { revision: number }

function setup(t: TestContext) {
  const db = new DatabaseSync(':memory:')
  const store = new ChatStore(db)
  const service = createWorkspace(store)
  const original = models.getProvider('deepseek')
  const fake = fauxProvider({ provider: 'deepseek', models: [{ id: 'books' }] })
  models.setProvider(fake.provider)
  t.after(async () => {
    await service.close()
    if (original) models.setProvider(original)
    assert.equal(fake.state.callCount, 0)
  })
  function request(path: string, method = 'GET', body?: unknown) {
    return service.app.request(`http://localhost/api/worlds/${path}`, {
      method,
      headers: { 'x-nobot': '1', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  }
  async function api<T>(path: string, method = 'GET', body?: unknown) {
    const res = await request(path, method, body)
    assert.ok(res.ok, `${method} ${path} returned HTTP ${res.status}`)
    return (await res.json()) as T
  }
  function preview(chat: ChatCursor, actor?: string) {
    const session = new ChatSession(store, chat)
    const target = actor ? session.participants.find((p) => p.characterId === actor)!.id : undefined
    return session
      .preview('deepseek/books', { type: 'ask', text: 'hello', target })
      .messages.map((m) => m.content)
      .join('\n')
  }
  return { store, request, api, preview, db }
}

test('Book edits, entry pagination and stale writes share a single library revision', async (t) => {
  const { api, request } = setup(t)
  const root = '1/books'
  assert.equal((await request(root, 'POST', { name: '坏文件', book: { entries: 1 } })).status, 400)
  const created = await api<Created>(root, 'POST', { name: '灯塔' })
  assert.equal(created.count, 0)
  assert.equal(created.skipped, 0)
  const path = `${root}/${created.id}`
  const entries = `${path}/entries`
  const [first] = await api<List>(root)
  const revision = first!.revision
  const entry = { title: '北岸', keys: ['moon'], content: '潮汐'.repeat(100), priority: 42 }
  const added = await api<Revision>(entries, 'POST', { revision, entry })
  assert.ok(added.revision > revision)
  assert.equal((await request(entries, 'POST', { revision, entry })).status, 409)
  const second = await api<Revision>(entries, 'POST', {
    revision: added.revision,
    entry: { content: '海岸', enabled: false },
  })
  const renamed = { name: '海图', description: '航海笔记' }
  assert.equal((await request(path, 'PATCH', { revision, ...renamed })).status, 409)
  await api(path, 'PATCH', { revision: second.revision, ...renamed })
  const page = await api<Page>(`${entries}?limit=1`)
  assert.equal(page.info.name, renamed.name)
  assert.equal(page.info.description, renamed.description)
  assert.ok(page.more)
  assert.equal(page.entries.length, 1)
  const row = page.entries[0]!
  assert.equal(row.title, '北岸')
  assert.equal(row.priority, 42)
  assert.ok(row.preview && row.preview.length < entry.content.length)
  assert.ok(!Object.hasOwn(row, 'content'))
  const next = await api<Page>(`${entries}?offset=1&limit=1`)
  assert.equal(next.entries[0]?.enabled, false)
  assert.equal(next.more, false)
  assert.deepEqual((await api<Page>(`${entries}?q=MOON`)).entries, [row])
  const item = `${entries}/${row.id}`
  const detail = await api<Detail>(item)
  assert.equal(detail.entry.content, entry.content)
  assert.equal(detail.revision, page.info.revision)
  const changed = await api<Revision>(item, 'PUT', { revision: detail.revision, entry: { ...entry, content: '夜航' } })
  assert.equal((await request(item, 'PUT', { revision: detail.revision, entry })).status, 409)
  assert.equal((await request(item, 'DELETE', { revision: detail.revision })).status, 409)
  assert.equal((await request(`${path}/copy`, 'POST', { revision: detail.revision, name: '旧副本' })).status, 409)
  assert.equal((await api<Detail>(item)).entry.content, '夜航')
  const removed = await api<Revision>(item, 'DELETE', { revision: changed.revision })
  assert.equal((await api<List>(root))[0]?.count, 1)
  assert.equal((await request(path, 'DELETE', { revision: changed.revision })).status, 409)
  assert.ok((await request(path, 'DELETE', { revision: removed.revision })).ok)
  assert.deepEqual(await api<List>(root), [])
})

test('Default tavern links isolate chat edits and preserve them while disabled', async (t) => {
  const { store, api, request, preview } = setup(t)
  const actor = store.characters.create({ name: '船长' })
  const start = () => store.start(1, { actors: [actor.id], muted: [] })
  const first = start()
  const second = start()
  store.lore.add(1, [{ constant: true, content: 'LOCAL_ONLY' }], first)
  const book = {
    spec: 'lorebook_v3',
    data: {
      description: '档案',
      extensions: { vendor: true },
      entries: [
        { constant: true, content: 'SHARED_OFFLINE', keys: [], use_regex: false },
        { constant: true, content: 'DO_NOT_IMPORT', extensions: { characterFilter: { names: ['秘密'] } } },
      ],
    },
  }
  const imported = await api<Created>('1/books', 'POST', { name: '共享资料', book })
  assert.equal(imported.count, 1)
  assert.equal(imported.skipped, 1)
  const path = `1/books/${imported.id}`
  const info = async (chat: ChatCursor) => (await api<List>(`1/books?chat=${chat.id}`))[0]!
  const link = (chat: ChatCursor, revision: number, enabled: boolean) =>
    api<Revision>(`${path}/link`, 'PUT', { chat: chat.id, revision, enabled })
  const initial = await info(first)
  assert.equal(initial.description, '档案')
  assert.equal(initial.linked, false)
  assert.equal(initial.links, 0)
  assert.doesNotMatch(preview(first), /SHARED_OFFLINE/)
  const worldLink = { revision: initial.revision, chat: null, enabled: true }
  assert.equal((await request(`${path}/link`, 'PUT', worldLink)).status, 400)
  const linked = await link(first, initial.revision, true)
  const active = preview(first)
  assert.match(active, /SHARED_OFFLINE/)
  assert.match(active, /LOCAL_ONLY/)
  assert.doesNotMatch(active, /DO_NOT_IMPORT/)
  assert.doesNotMatch(preview(second), /SHARED_OFFLINE|LOCAL_ONLY/)
  assert.partialDeepStrictEqual(await info(second), { linked: false, scope: 'base', readOnly: true })
  assert.partialDeepStrictEqual(await info(first), { linked: true, scope: 'chat', readOnly: false, overridden: false })
  const same = await link(first, linked.revision, true)
  assert.equal((await info(first)).links, 1)
  assert.equal(preview(first).match(/SHARED_OFFLINE/g)?.length, 1)
  assert.doesNotMatch(JSON.stringify(await api(`1/lore?chat=${first.id}`)), /SHARED_OFFLINE/)
  const both = await link(second, same.revision, true)
  assert.equal((await info(first)).links, 2)
  assert.match(preview(second), /SHARED_OFFLINE/)
  const row = (await api<Page>(`${path}/entries`)).entries[0]!
  const item = `${path}/entries/${row.id}`
  const source = (await api<Detail>(item)).entry
  const update = { revision: both.revision, entry: { ...source, content: 'UPDATED_NOTE' } }
  assert.equal((await request(item, 'PUT', update)).status, 409)
  assert.equal((await request(path, 'PATCH', { revision: both.revision, name: '改名' })).status, 409)
  assert.equal((await request(path, 'DELETE', { revision: both.revision })).status, 409)
  const changed = await api<Revision>(`${item}?chat=${first.id}`, 'PUT', update)
  assert.match(preview(second), /SHARED_OFFLINE/)
  assert.doesNotMatch(preview(second), /UPDATED_NOTE/)
  assert.match(preview(first), /UPDATED_NOTE/)
  assert.doesNotMatch(preview(first), /SHARED_OFFLINE/)
  assert.equal((await api<Detail>(item)).entry.content, 'SHARED_OFFLINE')
  assert.equal((await info(first)).overridden, true)
  assert.equal((await info(second)).overridden, false)
  assert.equal(
    (await request(`${path}/link`, 'PUT', { chat: first.id, revision: both.revision, enabled: false })).status,
    409,
  )
  assert.match(preview(first), /UPDATED_NOTE/)
  const unlinked = await link(first, changed.revision, false)
  assert.doesNotMatch(preview(first), /UPDATED_NOTE|SHARED_OFFLINE/)
  assert.match(preview(first), /LOCAL_ONLY/)
  assert.partialDeepStrictEqual(await info(first), { scope: 'base', readOnly: true, hasOverrides: true })
  assert.equal(
    (await request(`${item}?chat=${first.id}`, 'PUT', { ...update, revision: unlinked.revision })).status,
    409,
  )
  const restored = await link(first, unlinked.revision, true)
  assert.match(preview(first), /UPDATED_NOTE/)
  const onlyFirst = await link(second, restored.revision, false)
  const inactive = await link(first, onlyFirst.revision, false)
  assert.partialDeepStrictEqual(await info(first), { scope: 'base', links: 0, readOnly: false })
  const entry = { ...source, title: '新版', content: 'NEW_SOURCE' }
  const edited = await api<Revision>(item, 'PUT', { entry, revision: inactive.revision })
  const rebound = await link(first, edited.revision, true)
  assert.deepEqual((await api<Detail>(`${item}?chat=${first.id}`)).entry, { ...entry, content: 'UPDATED_NOTE' })
  assert.deepEqual((await api<Detail>(item)).entry, entry)
  const detached = await link(first, rebound.revision, false)
  await api(path, 'DELETE', { revision: detached.revision })
  assert.deepEqual(await api<List>('1/books'), [])
})

test('Book links enforce world, speaker and persona visibility before recursive activation or export', async (t) => {
  const { store, api, request, preview } = setup(t)
  const world = store.worlds.create('港湾')
  const other = store.worlds.create('高地')
  const actor = store.characters.create({ name: '信使' })
  const friend = store.characters.create({ name: '旅人' })
  const player = store.characters.create({ name: '守望者' })
  const outside = store.characters.create({ name: '外客', characterBook: { entries: [{ content: 'private' }] } })
  for (const member of [actor, friend, player]) store.cast.add(world.id, member.id)
  store.cast.add(other.id, outside.id)
  const roster = { actors: [actor.id, friend.id], muted: [] }
  const chat = store.start(world.id, { ...roster, player: player.id })
  const anonymous = store.start(world.id, { ...roster, player: null })
  const remote = store.start(other.id, { actors: [outside.id], muted: [] })
  const root = `${world.id}/books`
  const foreign = `${other.id}/books`
  const created = await api<Created>(root, 'POST', { name: '口令' })
  const path = `${root}/${created.id}`
  const initial = (await api<List>(root))[0]!.revision
  assert.deepEqual(
    (await api<List>(foreign)).map((item) => item.cardId),
    [outside.id],
  )
  assert.equal((await request(`${foreign}/${created.id}/export`)).status, 400)
  assert.equal((await request(`${root}/cards/${outside.id}`)).status, 400)
  assert.equal((await request(root, 'POST', { name: '越界', characterId: outside.id })).status, 400)
  assert.equal((await request(`${root}?chat=${remote.id}`)).status, 400)
  const foreignChat = `?chat=${remote.id}`
  for (const suffix of ['/entries', '/export'])
    assert.equal((await request(`${path}${suffix}${foreignChat}`)).status, 400)
  const illegal = { revision: initial, entry: { constant: true, content: 'FOREIGN' } }
  assert.equal((await request(`${path}/entries${foreignChat}`, 'POST', illegal)).status, 400)
  assert.equal(
    (await request(`${path}/link`, 'PUT', { revision: initial, chat: remote.id, enabled: true })).status,
    400,
  )
  const restricted = { constant: true, content: 'SECRET_CODE SIGNAL', characterIds: [actor.id], personaId: player.id }
  const entries = `${path}/entries`
  for (const change of [{ characterIds: [outside.id] }, { personaId: outside.id }]) {
    assert.equal(
      (await request(entries, 'POST', { revision: initial, entry: { ...restricted, ...change } })).status,
      400,
    )
  }
  const added = await api<Revision>(entries, 'POST', { revision: initial, entry: restricted })
  const next = await api<Revision>(entries, 'POST', {
    revision: added.revision,
    entry: { keys: ['SIGNAL'], content: 'CHAIN_HIT' },
  })
  const linked = await api<Revision>(`${path}/link`, 'PUT', { revision: next.revision, chat: chat.id, enabled: true })
  await api(`${path}/link`, 'PUT', { revision: linked.revision, chat: anonymous.id, enabled: true })
  const allowed = preview(chat, actor.id)
  assert.match(allowed, /SECRET_CODE/)
  assert.match(allowed, /CHAIN_HIT/)
  assert.doesNotMatch(preview(chat, friend.id), /SECRET_CODE|CHAIN_HIT/)
  assert.doesNotMatch(preview(anonymous, actor.id), /SECRET_CODE|CHAIN_HIT/)
  const exported = await api<Exported>(`${path}/export`)
  assert.equal(exported.skipped, 1)
  assert.deepEqual(
    exported.book.data.entries.map((item) => item.content),
    ['CHAIN_HIT'],
  )
  assert.ok(!JSON.stringify(exported).includes(actor.id))
  assert.doesNotMatch(JSON.stringify(exported), /SECRET_CODE/)
})

test('A V3 book is automatically extracted once, private until shared and independent from its source', async (t) => {
  const { store, api, request, preview } = setup(t)
  const book = {
    name: '卡内资料',
    description: '旧书',
    extensions: { vendor: { color: 9 } },
    scan_depth: 5,
    token_budget: 100,
    entries: [
      {
        id: 'key',
        constant: true,
        content: 'CARD_ONLY',
        enabled: true,
        insertion_order: 9,
        keys: [],
        use_regex: false,
        extensions: { unknown: ['test'] },
      },
    ],
  }
  const actor = store.characters.create({ name: '安', v3: { group_only_greetings: [] }, characterBook: book })
  const friend = store.characters.create({ name: '北' })
  const chat = store.start(1, { actors: [actor.id, friend.id], muted: [] })
  const root = '1/books'
  const catalog = await api<List>(root)
  assert.equal(catalog.length, 1)
  const source = catalog[0]!
  const otherChat = store.start(1, { actors: [friend.id], muted: [] })
  assert.deepEqual(await api<List>(`${root}/active?chat=${otherChat.id}`), [])
  const visible = await api<ReturnType<Books['active']>>(`${root}/active?chat=${chat.id}`)
  assert.equal(visible[0]?.id, source.id)
  assert.equal(visible[0]?.cardBudget, 100)
  assert.ok(!JSON.stringify(visible).includes('CARD_ONLY'))
  assert.ok(!JSON.stringify(visible).includes('旧书'))
  assert.equal(source.cardId, actor.id)
  assert.deepEqual(source.actors, [actor.id])
  assert.equal(source.cardBudget, 100)
  assert.deepEqual((await api<{ book: unknown }>(`${root}/cards/${actor.id}`)).book, book)
  assert.equal((await api<{ book: unknown }>(`${root}/cards/${friend.id}`)).book, null)
  assert.equal((await request(root, 'POST', { name: '无内嵌书', characterId: friend.id })).status, 400)
  assert.equal((await request(root, 'POST', { name: '来源冲突', characterId: actor.id, book })).status, 400)
  assert.equal(source.count, 1)
  assert.equal(source.skipped, 0)
  assert.match(preview(chat, actor.id), /CARD_ONLY/)
  assert.doesNotMatch(preview(chat, friend.id), /CARD_ONLY/)
  const path = `${root}/${source.id}`
  const page = await api<Page>(`${path}/entries`)
  const linked = await api<Revision>(`${path}/link`, 'PUT', {
    revision: page.info.revision,
    chat: chat.id,
    enabled: true,
  })
  assert.match(preview(chat, friend.id), /CARD_ONLY/)
  assert.equal(preview(chat, actor.id).match(/CARD_ONLY/g)?.length, 1)
  const copy = await api<ReturnType<Books['copy']>>(`${path}/copy`, 'POST', { revision: linked.revision, name: '副本' })
  assert.equal(copy.count, 1)
  assert.notEqual(copy.id, source.id)
  const clone = `${root}/${copy.id}`
  const linkedCopy = (await api<List>(`${root}?chat=${chat.id}`)).find((item) => item.id === copy.id)!
  assert.equal(linkedCopy.links, 0)
  assert.equal(linkedCopy.linked, false)
  assert.notEqual((await api<Page>(`${clone}/entries`)).entries[0]!.id, page.entries[0]!.id)
  assert.equal((await request(`${clone}/entries/${page.entries[0]!.id}`)).status, 400)
  const item = `${path}/entries/${page.entries[0]!.id}?chat=${chat.id}`
  await api(item, 'PUT', {
    revision: linked.revision,
    entry: { ...(await api<Detail>(item)).entry, content: 'EXTRACTED_ONLY' },
  })
  assert.doesNotMatch(preview(chat, actor.id), /CARD_ONLY/)
  const friendView = preview(chat, friend.id)
  assert.match(friendView, /EXTRACTED_ONLY/)
  assert.doesNotMatch(friendView, /CARD_ONLY/)
  assert.deepEqual(store.characters.get(actor.id).characterBook, book)
  const original = await api<Exported>(`${path}/export`)
  const scoped = await api<Exported>(`${path}/export?chat=${chat.id}`)
  const duplicate = await api<Exported>(`${clone}/export`)
  for (const result of [original, scoped, duplicate]) {
    assert.equal(result.skipped, 0)
    assert.equal(result.book.spec, 'lorebook_v3')
    assert.equal(result.book.data.token_budget, 100)
    assert.equal(result.book.data.scan_depth, 5)
    assert.deepEqual(result.book.data.extensions, book.extensions)
    assert.deepEqual(result.book.data.entries[0]?.extensions, book.entries[0]!.extensions)
  }
  assert.equal(scoped.book.data.entries[0]?.content, 'EXTRACTED_ONLY')
  assert.equal(original.book.data.entries[0]?.content, 'CARD_ONLY')
  assert.equal(duplicate.book.data.entries[0]?.content, 'CARD_ONLY')
})

async function boundBook(t: TestContext) {
  const service = setup(t)
  const { store, api } = service
  const world = store.worlds.create('港湾')
  const actor = store.characters.create({ name: '领航员' })
  store.cast.add(world.id, actor.id)
  const start = () => store.start(world.id, { actors: [actor.id], muted: [] })
  const first = start()
  const second = start()
  const root = `${world.id}/books`
  const book = { description: '底稿', entries: [{ name: '潮汐', keys: ['hello'], content: 'BASE_TIDE' }] }
  const created = await api<Created>(root, 'POST', { name: '航海日志', book })
  const path = `${root}/${created.id}`
  const base = await api<Page>(`${path}/entries`)
  const item = `/entries/${base.entries[0]!.id}`
  const query = `?chat=${first.id}`
  const info = async (chat: ChatCursor) =>
    (await api<List>(`${root}?chat=${chat.id}`)).find((b) => b.id === created.id)!
  let revision = base.info.revision
  async function write(suffix: string, method: string, data: Record<string, unknown> = {}) {
    const result = await api<Revision>(path + suffix, method, { ...data, revision })
    assert.ok(result.revision > revision)
    revision = result.revision
    return revision
  }
  await write('/link', 'PUT', { chat: null, enabled: true })
  await write('/link', 'PUT', { chat: first.id, enabled: true })
  return { ...service, root, path, first, second, item, query, info, write }
}

test('Chat overrides inherit later world changes field by field and world reset preserves chat edits', async (t) => {
  const { api, request, preview, path, first, second, item, query, info, write } = await boundBook(t)
  assert.partialDeepStrictEqual(await info(first), {
    scope: 'chat',
    linked: true,
    worldLinked: true,
    overridden: false,
  })
  assert.partialDeepStrictEqual(await info(second), { scope: 'world', linked: false, worldLinked: true })
  const base = (await api<Detail>(path + item)).entry
  const world = { ...base, content: 'WORLD_TIDE' }
  await write(`?chat=${second.id}`, 'PATCH', { name: '港湾', description: '冬季' })
  await write(item, 'PUT', { entry: world })
  assert.equal(preview(first).match(/WORLD_TIDE/g)?.length, 1)
  assert.match(preview(second), /WORLD_TIDE/)
  await write(query, 'PATCH', { name: '私人日志', description: '冬季' })
  const revision = await write(item + query, 'PUT', { entry: { ...world, content: 'CHAT_TIDE' } })
  assert.match(preview(first), /CHAT_TIDE/)
  assert.doesNotMatch(preview(first), /BASE_TIDE|WORLD_TIDE/)

  await write('', 'PATCH', { name: '北港', description: '春季' })
  const spring = { ...world, title: '春潮', keys: ['spring'], role: 'assistant' }
  await write(item, 'PUT', { entry: spring })
  assert.deepEqual((await api<Detail>(path + item + query)).entry, { ...spring, content: 'CHAT_TIDE' })
  assert.partialDeepStrictEqual(await info(first), { name: '私人日志', description: '春季', overridden: true })
  assert.partialDeepStrictEqual(await info(second), { name: '北港', description: '春季', overridden: true })
  assert.doesNotMatch(preview(first), /CHAT_TIDE|WORLD_TIDE/)
  assert.equal((await request(`${path}/overrides${query}`, 'DELETE', { revision })).status, 409)

  await write('/overrides', 'DELETE')
  assert.match(preview(first), /CHAT_TIDE/)
  assert.match(preview(second), /BASE_TIDE/)
  assert.deepEqual((await api<Detail>(path + item + query)).entry, { ...base, content: 'CHAT_TIDE' })
  assert.partialDeepStrictEqual(await info(first), { name: '私人日志', description: '底稿' })
  await write(`/overrides${query}`, 'DELETE')
  assert.partialDeepStrictEqual(await info(first), { name: '航海日志', overridden: false, hasOverrides: false })
  assert.match(preview(first), /BASE_TIDE/)
  assert.doesNotMatch(preview(first), /CHAT_TIDE/)
})

test('Scoped additions and deletions agree across search, prompt, export and independent copy', async (t) => {
  const { api, request, preview, root, path, first, second, item, query, info, write } = await boundBook(t)
  await write('/entries', 'POST', { entry: { constant: true, content: 'WORLD_MAP' } })
  await write(item + query, 'DELETE')
  assert.equal((await request(path + item + query)).status, 400)
  assert.equal((await info(first)).count, 1)
  assert.equal((await info(second)).count, 2)
  await write(query, 'PATCH', { name: '私藏', description: '密卷' })
  const revision = await write(`/entries${query}`, 'POST', { entry: { constant: true, content: 'CHAT_MAP' } })
  assert.equal((await api<Page>(`${path}/entries${query}&q=base_tide`)).entries.length, 0)
  assert.equal((await api<Page>(`${path}/entries${query}&q=chat_map`)).entries[0]?.preview, 'CHAT_MAP')
  assert.doesNotMatch(preview(first), /BASE_TIDE/)
  assert.match(preview(first), /CHAT_MAP/)
  assert.doesNotMatch(preview(second), /CHAT_MAP/)
  assert.match(preview(second), /BASE_TIDE/)
  const scoped = (await api<Exported>(`${path}/export${query}`)).book.data
  assert.partialDeepStrictEqual(scoped, { name: '私藏', description: '密卷' })
  assert.deepEqual(
    scoped.entries.map((e) => e.content),
    ['WORLD_MAP', 'CHAT_MAP'],
  )
  const copy = await api<ReturnType<Books['copy']>>(`${path}/copy${query}`, 'POST', { revision, name: '副本' })
  await write(`/overrides${query}`, 'DELETE')
  assert.match(preview(first), /BASE_TIDE/)
  assert.doesNotMatch(preview(first), /CHAT_MAP/)
  const duplicate = (await api<Exported>(`${root}/${copy.id}/export`)).book.data
  assert.deepEqual(duplicate, { ...scoped, name: '副本' })

  await write(item, 'DELETE')
  assert.doesNotMatch(preview(first), /BASE_TIDE/)
  assert.doesNotMatch(preview(second), /BASE_TIDE/)
  await write('/link', 'PUT', { chat: null, enabled: false })
  assert.match(preview(first), /BASE_TIDE/)
  assert.doesNotMatch(preview(second), /BASE_TIDE|WORLD_MAP/)
  assert.deepEqual(
    (await api<Exported>(`${path}/export`)).book.data.entries.map((e) => e.content),
    ['BASE_TIDE'],
  )
  await write('/link', 'PUT', { chat: null, enabled: true })
  assert.match(preview(second), /WORLD_MAP/)
  assert.doesNotMatch(preview(second), /BASE_TIDE/)
})

test('Racing chat and world saves on one revision commit only the winning edit', async (t) => {
  const { request, path, first, second, query, info } = await boundBook(t)
  const { revision, description } = await info(first)
  const [world, chat] = await Promise.all([
    request(path, 'PATCH', { revision, description, name: '港湾' }),
    request(path + query, 'PATCH', { revision, description, name: '私藏' }),
  ])
  assert.deepEqual([world.status, chat.status].sort(), [200, 409])
  assert.equal((await info(first)).name, world.ok ? '港湾' : '私藏')
  assert.equal((await info(second)).name, world.ok ? '港湾' : '航海日志')
  assert.equal((await info(first)).revision, revision + 1)
})
test('An independent branch retains active and suspended book overrides without sharing writes', async (t) => {
  const { store, api, preview } = setup(t)
  const actor = store.characters.create({ name: 'A', greeting: 'Hello' })
  const chat = store.start(1, { actors: [actor.id], muted: [] })
  const { id } = await api<Created>('1/books', 'POST', { name: 'Book' })
  const path = `1/books/${id}`
  const first = `?chat=${chat.id}`
  const enabled = await api<Revision>(`${path}/link`, 'PUT', { revision: 1, chat: chat.id, enabled: true })
  const added = await api<Revision>(`${path}/entries${first}`, 'POST', {
    revision: enabled.revision,
    entry: { content: 'OWN_EXTRA', constant: true },
  })
  const clone = await store.files.fork(chat)
  assert.match(preview(clone), /OWN_EXTRA/)
  const { entries } = await api<Page>(`${path}/entries${first}`)
  const removed = await api<Revision>(`${path}/entries/${entries[0]!.id}${first}`, 'DELETE', {
    revision: added.revision,
  })
  assert.doesNotMatch(preview(chat), /OWN_EXTRA/)
  assert.match(preview(clone), /OWN_EXTRA/)
  const disabled = await api<Revision>(`${path}/link`, 'PUT', {
    revision: removed.revision,
    chat: clone.id,
    enabled: false,
  })
  const next = await store.files.fork(clone)
  assert.doesNotMatch(preview(next), /OWN_EXTRA/)
  await api(`${path}/link`, 'PUT', { revision: disabled.revision, chat: next.id, enabled: true })
  assert.match(preview(next), /OWN_EXTRA/)
  assert.doesNotMatch(preview(clone), /OWN_EXTRA/)
})
test('Disabling an added world entry suspends dependent chat overrides until reactivation or reset', async (t) => {
  const { api, preview, path, query, first, second, info, write } = await boundBook(t)
  await write('/entries', 'POST', { entry: { content: 'WORLD_ONLY', constant: true, scanDepth: 5 } })
  const entry = (await api<Page>(`${path}/entries?q=WORLD_ONLY`)).entries[0]!
  const item = `/entries/${entry.id}`
  await write(item + query, 'PUT', { entry: { content: 'LOCAL_EDIT', constant: true } })
  const read = async () => (await api<Detail>(path + item + query)).entry
  assert.equal((await read()).scanDepth, undefined)
  assert.match(preview(first), /LOCAL_EDIT/)
  assert.match(preview(second), /WORLD_ONLY/)
  await write('/link', 'PUT', { chat: null, enabled: false })
  assert.doesNotMatch(preview(first), /WORLD_ONLY|LOCAL_EDIT/)
  await write('/link', 'PUT', { chat: null, enabled: true })
  assert.match(preview(first), /LOCAL_EDIT/)
  await write('/overrides', 'DELETE')
  assert.doesNotMatch(preview(first), /WORLD_ONLY|LOCAL_EDIT/)
  assert.equal((await info(first)).hasOverrides, false)
})
test('Related sources are inert until selected, resolve once per world and respect speakers before recursion', async (t) => {
  const { store, api, request, preview } = setup(t)
  const data = { entries: [{ keys: ['hello'], content: 'REMOTE_SIGNAL' }] }
  const actor = store.characters.create({
    name: 'A',
    extensions: {
      world: 'Local',
      chub: {
        related_lorebooks: [
          { path: 'lorebooks/demo/book', commit_ref: 'main', book: null },
          { path: 'https://chub.ai/lorebooks/demo/book' },
          { path: 'lorebooks/demo/inline', book: data },
          { path: 'https://untrusted.example/secret' },
          { path: 'lorebooks/demo/other', commit_ref: 'past' },
        ],
      },
    },
  })
  const peer = store.characters.create({ name: 'B' })
  const roster = { actors: [actor.id, peer.id], muted: [] }
  const chat = store.start(1, roster)
  const second = store.start(1, roster)
  const other = store.worlds.create('Elsewhere')
  store.cast.add(other.id, actor.id)
  const isolated = store.start(other.id, { actors: [actor.id], muted: [] })
  const root = '1/books'
  const path = `${root}/cards/${actor.id}`
  const local = store.books.create(1, { name: 'Local' }, { entries: [{ constant: true, content: 'LOCAL_SIGNAL' }] })
  const info = async () => (await api<{ related: import('../shared/imports.ts').RelatedBook[] }>(path)).related
  const initial = await info()
  assert.deepEqual(
    initial.map((r) => r.kind),
    ['local', 'remote', 'inline', 'unsupported', 'unsupported'],
  )
  assert.ok(initial.every((r) => !r.linked))
  assert.equal(initial[0]!.bookId, local.id)
  assert.equal(initial[1]!.source, 'lorebooks/demo/book')
  assert.equal(store.books.list(1).length, 1)
  assert.doesNotMatch(preview(chat, actor.id), /SIGNAL/)
  const update = (i: number, enabled = true) =>
    api<Created>(`${path}/related`, 'POST', { key: initial[i]!.key, enabled })
  for (const key of ['0'.repeat(64), initial[3]!.key, initial[4]!.key])
    assert.equal((await request(`${path}/related`, 'POST', { key, enabled: true })).status, 409)
  await update(0)
  const created = await update(2)
  assert.equal((await update(2)).id, created.id)
  assert.equal(store.books.list(1).length, 2)
  assert.match(preview(chat, actor.id), /LOCAL_SIGNAL/)
  assert.match(preview(second, actor.id), /REMOTE_SIGNAL/)
  assert.doesNotMatch(preview(chat, peer.id), /SIGNAL/)
  assert.doesNotMatch(preview(isolated, actor.id), /SIGNAL/)
  assert.equal((await info())[2]!.linked, true)
  await update(2, false)
  assert.doesNotMatch(preview(chat, actor.id), /REMOTE_SIGNAL/)
  assert.equal((await update(2)).id, created.id)
  assert.equal(store.books.list(1).length, 2)
  const details = () => store.books.list(1).find((b) => b.id === created.id)!
  assert.throws(() => store.books.remove(1, created.id, details().revision), { code: 'BOOK_HAS_CHARACTERS' })
  store.books.link(1, created.id, details().revision, chat.id, true)
  assert.equal(preview(chat, actor.id).split('REMOTE_SIGNAL').length, 2)
  assert.match(preview(chat, peer.id), /REMOTE_SIGNAL/)
  assert.doesNotMatch(preview(second, peer.id), /REMOTE_SIGNAL/)
  store.books.link(1, created.id, details().revision, chat.id, false)
  assert.doesNotMatch(preview(chat, peer.id), /REMOTE_SIGNAL/)
  const existing = store.books.importSource(1, 'lorebooks/demo/book', 'Downloaded', {
    entries: [{ constant: true, content: 'REUSE_EXISTING' }],
  })
  assert.equal((await update(1)).id, existing.id)
  assert.match(preview(chat, actor.id), /REUSE_EXISTING/)
  assert.throws(() => store.books.importSource(1, 'lorebooks/demo/book', 'Duplicate', data), {
    code: 'BOOK_SOURCE_EXISTS',
  })
  assert.throws(() => store.books.importSource(1, 'lorebooks/demo/empty', 'Empty', { entries: [] }), {
    code: 'EMPTY_LOREBOOK',
  })
  assert.equal(store.books.list(1).length, 3)
  assert.equal(store.books.list(other.id).length, 0)
})

test('Actor-only links never widen entry restrictions, survive chat overrides and reject stale or foreign targets', async (t) => {
  const { store, request, preview } = setup(t)
  const actor = store.characters.create({ name: 'Actor' })
  const other = store.characters.create({ name: 'Other' })
  const world = store.worlds.create('Check')
  store.cast.add(world.id, actor.id)
  const { id } = store.books.create(world.id, { name: 'Source' })
  const path = `${world.id}/books/${id}/characters/`
  assert.equal((await request(path + other.id, 'PUT', { revision: 1, enabled: true })).status, 400)
  assert.equal((await request(path + actor.id, 'PUT', { revision: 1, enabled: true })).status, 200)
  assert.equal((await request(path + actor.id, 'PUT', { revision: 1, enabled: false })).status, 409)
  store.cast.remove(world.id, actor.id)
  assert.deepEqual(store.books.list(world.id)[0]?.actors, [])
  store.cast.add(world.id, actor.id)
  store.cast.add(world.id, other.id)
  const info = () => store.books.list(world.id)[0]!
  store.books.change(
    world.id,
    id,
    info().revision,
    undefined,
    entrySchema.parse({
      constant: true,
      content: 'PRIVATE_KEY',
      characterIds: [other.id],
    }),
  )
  store.books.linkCharacter(world.id, id, info().revision, actor.id, true)
  const chat = store.start(world.id, { actors: [actor.id, other.id], muted: [] })
  assert.doesNotMatch(preview(chat, actor.id), /PRIVATE_KEY/)
  assert.doesNotMatch(preview(chat, other.id), /PRIVATE_KEY/)
  store.books.linkCharacter(world.id, id, info().revision, other.id, true)
  assert.match(preview(chat, other.id), /PRIVATE_KEY/)
  assert.doesNotMatch(preview(chat, actor.id), /PRIVATE_KEY/)
})

test('Persona books follow the selected human, keep character books private and invalidate warm prompts', async (t) => {
  const { store, request, api, preview } = setup(t)
  const player = store.characters.create({
    name: 'Reader',
    characterBook: { name: 'Private', entries: [{ content: 'PRIVATE_CARD', constant: true }] },
  })
  const actor = store.characters.create({ name: 'Guide' })
  const peer = store.characters.create({ name: 'Peer' })
  const roster = { actors: [actor.id, peer.id], muted: [], player: player.id }
  const chat = store.start(1, roster)
  const other = store.start(1, { actors: [player.id], player: null, muted: [] })
  const world = store.worlds.create('Other')
  for (const person of [actor, peer, player]) store.cast.add(world.id, person.id)
  const elsewhere = store.start(world.id, roster)
  const { id } = store.books.create(
    1,
    { name: 'Journal', description: 'HIDDEN_DESCRIPTION' },
    {
      entries: [{ constant: true, content: 'PLAYER_JOURNAL' }],
    },
  )
  const allowed = store.books.change(
    1,
    id,
    1,
    undefined,
    entrySchema.parse({ content: 'GUIDE_ONLY', constant: true, characterIds: [actor.id] }),
  )
  const info = store.books.change(
    1,
    id,
    allowed.revision,
    undefined,
    entrySchema.parse({ content: 'DIFFERENT_PERSONA', constant: true, personaId: peer.id }),
  )
  const path = `1/books/personas/${player.id}`
  const next = { id, revision: info.revision }
  const active = () => api<ReturnType<Books['active']>>(`1/books/active?chat=${chat.id}`)
  assert.deepEqual(await active(), [])
  assert.doesNotMatch(preview(chat, actor.id), /PRIVATE_CARD|PLAYER_JOURNAL/)
  const check = store.prompts.snapshot(1, chat, [actor.id])
  assert.equal((await request(path, 'PUT', { previous: null, next })).status, 200)
  assert.throws(check, { code: 'PROMPT_CONTEXT_CONFLICT' })
  assert.equal((await request(path, 'PUT', { previous: null, next })).status, 409)
  assert.deepEqual(
    (await active()).map((item) => item.id),
    [id],
  )
  const options = await api<ReturnType<Books['personaChoices']>>('1/books/personas')
  assert.doesNotMatch(JSON.stringify(options), /HIDDEN_DESCRIPTION|PLAYER_JOURNAL|PRIVATE_CARD/)
  assert.deepEqual(options.find((book) => book.id === id)?.personas, [player.id])
  const contents = preview(chat, actor.id)
  assert.match(contents, /PLAYER_JOURNAL/)
  assert.match(contents, /GUIDE_ONLY/)
  assert.doesNotMatch(contents, /PRIVATE_CARD|DIFFERENT_PERSONA/)
  assert.match(preview(chat, peer.id), /PLAYER_JOURNAL/)
  assert.doesNotMatch(preview(chat, peer.id), /PRIVATE_CARD|GUIDE_ONLY|DIFFERENT_PERSONA/)
  assert.doesNotMatch(preview(elsewhere, actor.id), /PLAYER_JOURNAL|PRIVATE_CARD/)
  assert.match(preview(other), /PRIVATE_CARD/)
  assert.doesNotMatch(preview(other), /PLAYER_JOURNAL/)
  assert.throws(() => store.books.publicPage(1, id, chat.id, 0), { code: 'BOOK_NOT_FOUND' })
  assert.ok(store.books.export(1, id).notices.includes('persona'))
  const speaker = store.participants.list(chat).find((p) => p.characterId === actor.id)
  const read = (chat: ChatCursor) => store.lore.forPrompt(1, chat, [actor.id])
  assert.deepEqual(
    speakerLore(read(chat), speaker, player.id).map((item) => item.source),
    ['persona', 'persona'],
  )
  assert.deepEqual(speakerLore(read(chat), speaker, peer.id), [])
  const unselected = store.changeParticipant(chat, 1, { type: 'select', controller: 'human', characterId: null })
  assert.deepEqual(read(unselected), [])
  assert.deepEqual(await active(), [])
  const restored = store.changeParticipant(unselected, 1, {
    type: 'select',
    controller: 'human',
    characterId: player.id,
  })
  assert.match(preview(restored, actor.id), /PLAYER_JOURNAL/)
})

test('A book linked at several scopes resolves once and respects chat, world, persona and character priority', (t) => {
  const { store, preview } = setup(t)
  const world = store.worlds.create('Story').id
  const actor = store.characters.create({ name: 'A' })
  const peer = store.characters.create({ name: 'B' })
  const player = store.characters.create({ name: 'P' })
  for (const person of [actor, peer, player]) store.cast.add(world, person.id)
  const chat = store.start(world, { actors: [actor.id, peer.id], muted: [], player: player.id })
  const { id } = store.books.create(world, { name: 'Notes' }, { entries: [{ content: 'BASE_NOTE', constant: true }] })
  const info = () => store.books.list(world, chat.id)[0]!
  const speaker = store.participants.list(chat).find((p) => p.characterId === actor.id)
  const sources = () =>
    speakerLore(store.lore.forPrompt(world, chat, [actor.id]), speaker, player.id).map((s) => s.source)
  store.books.linkCharacter(world, id, info().revision, actor.id, true)
  assert.deepEqual(sources(), ['character'])
  assert.doesNotMatch(preview(chat, peer.id), /BASE_NOTE/)
  store.books.linkPersona(world, player.id, null, info())
  assert.deepEqual(sources(), ['persona'])
  assert.match(preview(chat, peer.id), /BASE_NOTE/)
  const entry = store.books.page(world, id, '', 0, 1).entries[0]!.id
  store.books.link(world, id, info().revision, null, true)
  store.books.change(world, id, info().revision, entry, entrySchema.parse({ content: 'WORLD_NOTE', constant: true }))
  assert.deepEqual(sources(), ['world'])
  assert.deepEqual(preview(chat, actor.id).match(/\w+_NOTE/g), ['WORLD_NOTE'])
  store.books.link(world, id, info().revision, chat.id, true)
  store.books.change(
    world,
    id,
    info().revision,
    entry,
    entrySchema.parse({ content: 'CHAT_NOTE', constant: true }),
    chat.id,
  )
  assert.deepEqual(sources(), ['chat'])
  assert.deepEqual(preview(chat, actor.id).match(/\w+_NOTE/g), ['CHAT_NOTE'])
  store.books.link(world, id, info().revision, chat.id, false)
  assert.deepEqual(sources(), ['world'])
  store.books.link(world, id, info().revision, null, false)
  assert.deepEqual(sources(), ['persona'])
  assert.deepEqual(preview(chat, actor.id).match(/\w+_NOTE/g), ['BASE_NOTE'])
  store.books.linkPersona(world, player.id, info(), null)
  assert.deepEqual(sources(), ['character'])
  assert.doesNotMatch(preview(chat, peer.id), /BASE_NOTE/)
})

test('Persona links replace atomically, reject stale and foreign choices, and detach on cast removal', async (t) => {
  const { store, request } = setup(t)
  const player = store.characters.create({ name: 'Player' })
  const world = store.worlds.create('Custom').id
  const book = (scope: number, name: string) => ({ id: store.books.create(scope, { name }).id, revision: 1 })
  const one = book(world, 'First')
  const two = book(world, 'Second')
  const foreign = book(1, 'Other')
  const ref = (id: string) => ({ id, revision: store.books.personaChoices(world).find((b) => b.id === id)!.revision })
  const bound = () =>
    store.books
      .personaChoices(world)
      .filter((b) => b.personas.includes(player.id))
      .map((b) => b.id)
  type Ref = ReturnType<typeof ref> | null
  const set = async (previous: Ref, next: Ref) =>
    (await request(`${world}/books/personas/${player.id}`, 'PUT', { previous, next })).status
  assert.equal(await set(null, one), 400)
  store.cast.add(world, player.id)
  assert.equal(await set(null, one), 200)
  assert.throws(() => store.books.remove(world, one.id, ref(one.id).revision), { code: 'BOOK_HAS_CHARACTERS' })
  assert.equal(await set(ref(one.id), foreign), 400)
  assert.equal(await set(null, two), 409)
  assert.equal(await set(one, two), 409)
  store.books.rename(world, two.id, two.revision, { name: 'New', description: '' })
  assert.equal(await set(ref(one.id), two), 409)
  assert.deepEqual(bound(), [one.id])
  const before = ref(one.id)
  assert.equal(await set(before, ref(two.id)), 200)
  assert.ok(ref(one.id).revision > before.revision)
  assert.deepEqual(bound(), [two.id])
  assert.equal(await set(before, null), 409)
  assert.equal(await set(ref(two.id), null), 200)
  assert.deepEqual(bound(), [])
  assert.equal(await set(null, ref(one.id)), 200)
  store.cast.remove(world, player.id)
  store.cast.add(world, player.id)
  assert.deepEqual(bound(), [])
})

test('The card budget follows the selected book scope, including a zero limit and an explicit unlimited override', async (t) => {
  const { store, api, request, preview } = setup(t)
  const actor = store.characters.create({
    name: 'Guide',
    characterBook: { name: 'Atlas', token_budget: 500, entries: [{ constant: true, content: 'ATLAS_TEXT' }] },
  })
  const world = store.worlds.create('Other world')
  store.cast.add(world.id, actor.id)
  const roster = { actors: [actor.id], muted: [] }
  const first = store.start(world.id, roster)
  const second = store.start(world.id, roster)
  const home = store.start(1, roster)
  const [book] = store.books.list(world.id)
  assert.ok(book)
  assert.equal(book.originalBudget, 500)
  assert.notEqual(book.id, store.books.list(1)[0]!.id)
  const url = `${world.id}/books/${book.id}`
  const update = (revision: number, budget: number | null, chat?: number) =>
    api<Revision>(`${url}/budget${chat ? `?chat=${chat}` : ''}`, 'PUT', { revision, budget })
  assert.match(preview(first), /ATLAS_TEXT/)
  const initial = await update(book.revision, 600)
  assert.equal((await request(`${url}/budget`, 'PUT', { budget: 0, revision: book.revision })).status, 409)
  for (const budget of [-1, 3.5, '42'])
    assert.equal((await request(`${url}/budget`, 'PUT', { budget, revision: initial.revision })).status, 400)
  assert.equal(
    (await request(`1/books/${book.id}/budget`, 'PUT', { budget: 0, revision: initial.revision })).status,
    400,
  )
  const shared = store.books.link(world.id, book.id, initial.revision, null, true)
  const blocked = await update(shared.revision, 0)
  assert.doesNotMatch(preview(first), /ATLAS_TEXT/)
  assert.doesNotMatch(preview(second), /ATLAS_TEXT/)
  assert.match(preview(home), /ATLAS_TEXT/)
  const linked = store.books.link(world.id, book.id, blocked.revision, first.id, true)
  const local = await update(linked.revision, null, first.id)
  assert.match(preview(first), /ATLAS_TEXT/)
  assert.doesNotMatch(preview(second), /ATLAS_TEXT/)
  assert.equal(store.books.list(world.id, first.id)[0]!.cardBudget, null)
  assert.equal(store.books.export(world.id, book.id, first.id).book.data.token_budget, undefined)
  assert.equal(store.books.export(world.id, book.id).book.data.token_budget, 0)
  const renamed = store.books.rename(
    world.id,
    book.id,
    local.revision,
    { name: 'My atlas', description: 'My notes' },
    first.id,
  )
  assert.equal(renamed.cardBudget, null)
  const limited = await update(renamed.revision, 1000, first.id)
  assert.equal(store.books.list(world.id, first.id)[0]!.name, 'My atlas')
  const reset = store.books.reset(world.id, book.id, limited.revision, first.id)
  assert.equal(reset.cardBudget, 0)
  assert.doesNotMatch(preview(first), /ATLAS_TEXT/)
  assert.equal(store.characters.get(actor.id).characterBook!.token_budget, 500)
})

test('An old card is extracted once, edited independently, and stays unlinked or deleted across reopens', async (t) => {
  const { store, preview, db } = setup(t)
  const card = store.characters.create({ name: 'Old card' })
  const chat = store.start(1, { actors: [card.id], muted: [] })
  const source = { name: 'Notes', entries: [{ constant: true, content: 'ORIGINAL_ONLY' }] }
  db.prepare("UPDATE characters SET definition=json_set(definition,'$.characterBook',json(?)) WHERE id=?").run(
    JSON.stringify(source),
    card.id,
  )
  store.cardBooks.initialize()
  store.cardBooks.initialize()
  assert.equal(store.books.list(1).length, 1)
  const [book] = store.books.list(1)
  assert.ok(book)
  assert.equal(preview(chat).match(/ORIGINAL_ONLY/g)?.length, 1)
  const row = store.books.page(1, book.id, '', 0, 10).entries[0]!
  const edited = store.books.change(
    1,
    book.id,
    book.revision,
    row.id,
    entrySchema.parse({ constant: true, content: 'EDITED_ONLY' }),
  )
  store.characters.update(card.id, { name: 'Renamed', characterBook: source })
  assert.equal(store.books.list(1)[0]?.id, book.id)
  assert.match(preview(chat), /EDITED_ONLY/)
  assert.doesNotMatch(preview(chat), /ORIGINAL_ONLY/)
  const detached = store.books.linkCharacter(1, book.id, edited.revision, card.id, false)
  store.cardBooks.initialize()
  assert.doesNotMatch(preview(chat), /ORIGINAL_ONLY|EDITED_ONLY/)
  store.books.remove(1, book.id, detached.revision)
  store.cardBooks.initialize()
  assert.deepEqual(store.books.list(1), [])
  assert.doesNotMatch(preview(chat), /ORIGINAL_ONLY|EDITED_ONLY/)
  store.characters.update(card.id, {
    characterBook: { name: 'New', entries: [{ constant: true, content: 'NEW_SOURCE' }] },
  })
  assert.match(preview(chat), /NEW_SOURCE/)
  assert.equal(store.books.list(1).length, 1)
})

test('Replacement and duplication respect edits, account-local ownership and per-book limits', async (t) => {
  const { store, preview } = setup(t)
  const source = { name: 'Shared name', token_budget: 0, entries: [{ constant: true, content: 'ORIGINAL_A' }] }
  const a = store.characters.create({ name: 'A', characterBook: source })
  const b = store.characters.duplicate(a.id, { name: 'B' })
  const chat = store.start(1, { actors: [a.id, b.id], muted: [] })
  const books = store.books.list(1)
  assert.equal(books.length, 2)
  const first = books.find((item) => item.cardId === a.id)!
  const second = books.find((item) => item.cardId === b.id)!
  assert.notEqual(first.id, second.id)
  const changed = store.books.setCardBudget(1, first.id, first.revision, 100)
  assert.match(preview(chat, a.id), /ORIGINAL_A/)
  assert.doesNotMatch(preview(chat, b.id), /ORIGINAL_A/)
  store.books.link(1, second.id, second.revision, chat.id, true)
  assert.equal(preview(chat, a.id).match(/ORIGINAL_A/g)?.length, 1)
  store.characters.update(a.id, { characterBook: { entries: [{ constant: true, content: 'REPLACEMENT' }] } })
  const retained = store.books.list(1).find((item) => item.id === first.id)
  assert.ok(retained && retained.revision > changed.revision)
  assert.deepEqual(retained.actors, [])
  assert.match(preview(chat, a.id), /REPLACEMENT/)
  assert.doesNotMatch(preview(chat, a.id), /ORIGINAL_A/)
  store.characters.update(a.id, { characterBook: null })
  assert.doesNotMatch(preview(chat, a.id), /REPLACEMENT/)
})

test('Card filters hide restricted rows until mapped, and remapping preserves local text edits and denies public readers', async (t) => {
  const { store, api, request, preview } = setup(t)
  const actor = store.characters.create({
    name: 'Mapped',
    characterBook: { entries: [{ content: 'PRIVATE_NOTE', constant: true, characterFilter: { names: ['owner'] } }] },
  })
  const other = store.characters.create({ name: 'Other' })
  const chat = store.start(1, { actors: [actor.id, other.id], muted: [] })
  const [only] = store.books.list(1)
  assert.ok(only)
  assert.equal(only.count, 0)
  assert.equal(only.unmapped, 1)
  const filters = `1/books/cards/${actor.id}/filters`
  const bind = (revision: number, id?: string) =>
    api<Revision>(filters, 'PUT', {
      revision,
      bindings: id ? [{ type: 'character', source: 'owner', target: id }] : [],
    })
  await bind(0, actor.id)
  const path = `1/books/${only.id}`
  const page = await api<Page>(`${path}/entries`)
  assert.equal(page.info.unmapped, 0)
  const row = page.entries[0]!
  const target = `${path}/entries/${row.id}`
  const detail = await api<Detail>(target)
  assert.equal(detail.mapped, true)
  assert.equal(
    (await request(target, 'PUT', { revision: detail.revision, entry: { ...detail.entry, visibility: [] } })).status,
    400,
  )
  const changed = await api<Revision>(target, 'PUT', {
    revision: detail.revision,
    entry: { ...detail.entry, content: 'LOCAL_PRIVATE' },
  })
  const linked = store.books.link(1, only.id, changed.revision, chat.id, true)
  assert.match(preview(chat, actor.id), /LOCAL_PRIVATE/)
  assert.doesNotMatch(preview(chat, other.id), /PRIVATE/)
  assert.deepEqual(store.books.publicPage(1, only.id, chat.id, 0).entries, [])
  assert.equal(store.books.export(1, only.id, chat.id).book.data.entries.length, 0)
  const portable = store.books.exportWorldInfo(1, only.id, chat.id)
  assert.deepEqual(portable.book.entries[0]?.characterFilter, [{ type: 'character', name: 'owner', state: 'oneOf' }])
  assert.equal(portable.book.entries[0]?.content, 'LOCAL_PRIVATE')
  assert.ok(!JSON.stringify(portable.book).includes(actor.id))
  const duplicate = store.books.copy(1, only.id, linked.revision, 'Copy', chat.id)
  assert.deepEqual(store.books.exportWorldInfo(1, duplicate.id).book.entries, portable.book.entries)
  await bind(1)
  const blocked = store.books.exportWorldInfo(1, only.id, chat.id)
  assert.equal(blocked.unmapped, 1)
  assert.equal(blocked.skipped, 1)
  assert.deepEqual(blocked.book.entries, {})
  assert.equal(store.books.list(1, chat.id).find((b) => b.id === only.id)!.count, 0)
  assert.doesNotMatch(preview(chat, actor.id), /PRIVATE/)
  await bind(2, other.id)
  assert.doesNotMatch(preview(chat, actor.id), /PRIVATE/)
  assert.match(preview(chat, other.id), /LOCAL_PRIVATE/)
  assert.equal(store.books.page(1, only.id, '', 0, 10).entries[0]!.id, row.id)
})

test('World Info exports the selected layers and preserves foreign IDs, trigger semantics and usable filters', async (t) => {
  const { api, store, request } = setup(t)
  const actor = store.characters.create({ name: 'Actor', tags: ['local-topic'] })
  const player = store.characters.create({ name: 'Persona' })
  const chat = store.start(1, { actors: [actor.id], muted: [], player: player.id })
  const rules = [
    { type: 'character', name: 'A', state: 'oneOf' },
    { type: 'persona', name: 'P.png', state: 'required' },
    { type: 'tag', name: 'T', state: 'excluded' },
  ]
  const bindings = rules.map(({ type, name }, i) => ({
    type,
    source: name,
    target: [actor.id, player.id, 'local-topic'][i],
  }))
  const source = {
    uid: 17,
    key: ['rain', '/sky/i'],
    keysecondary: ['cloud', '/sea/'],
    selective: true,
    selectiveLogic: 3,
    comment: 'Conditions',
    content: 'BASE',
    order: 0,
    displayIndex: 13,
    position: 4,
    depth: 0,
    role: 2,
    disable: true,
    constant: false,
    probability: 0,
    useProbability: true,
    scanDepth: 0,
    excludeRecursion: true,
    preventRecursion: true,
    delayUntilRecursion: 2,
    sticky: 1,
    cooldown: 2,
    delay: 3,
    matchWholeWords: false,
    caseSensitive: true,
    group: 'weather',
    groupWeight: 20,
    groupOverride: true,
    matchScenario: true,
    ignoreBudget: true,
    characterFilter: rules,
    triggers: ['normal'],
  }
  const saved = await api<Created>('1/books', 'POST', {
    name: 'Sky',
    bindings,
    book: { entries: { 17: source, 48: { content: 'Second' } } },
  })
  assert.equal(saved.count, 2)
  const path = `1/books/${saved.id}`
  const url = `${path}/export?format=world-info`
  const format = () => api<ReturnType<Books['exportWorldInfo']>>(url)
  assert.equal((await request(`${path}/export?format=unsupported`)).status, 400)
  const result = await format()
  assert.equal(result.skipped, 0)
  const verify = (stamp: string, scope = '') => request(`${path}/export/check${scope}`, 'POST', { stamp })
  assert.equal((await verify(result.stamp)).status, 200)
  assert.equal((await verify(result.stamp, `?chat=${chat.id}`)).status, 409)
  assert.deepEqual(result.notices, ['filters'])
  assert.partialDeepStrictEqual(result.book.entries[17]!, source)
  assert.equal(result.book.entries[48]?.uid, 48)
  assert.ok(!JSON.stringify(result).includes(actor.id))
  assert.ok(!JSON.stringify(result).includes(player.id))
  assert.doesNotMatch(JSON.stringify(result), /local-topic|bindings/)
  const copy = await api<Created>('1/books', 'POST', { name: 'Copy', bindings, book: result.book })
  assert.equal(copy.count, 2)
  assert.deepEqual(store.books.exportWorldInfo(1, copy.id).book.entries, result.book.entries)
  const v3 = await api<Exported>(`${path}/export?format=v3`)
  assert.equal(v3.book.spec, 'lorebook_v3')
  assert.equal(v3.issues[0]?.reason, 'visibility')
  assert.doesNotMatch(JSON.stringify(v3.book), /BASE|local-topic|bindings/)
  const revision = store.books.link(1, saved.id, 1, chat.id, true).revision
  assert.equal((await verify(result.stamp)).status, 409)
  const row = store.books.page(1, saved.id, 'BASE', 0, 1, chat.id).entries[0]!
  const detail = store.books.entry(1, saved.id, row.id, chat.id)
  const update = store.books.change(
    1,
    saved.id,
    revision,
    row.id,
    { ...detail.entry, content: 'LOCAL', enabled: true },
    chat.id,
  )
  const edited = await api<ReturnType<Books['exportWorldInfo']>>(`${url}&chat=${chat.id}`)
  assert.equal(edited.book.entries[17]?.disable, false)
  assert.equal(edited.book.entries[17]?.content, 'LOCAL')
  assert.equal((await format()).book.entries[17]?.content, 'BASE')
  store.books.change(1, saved.id, update.revision, row.id, { ...detail.entry, visibility: [] }, chat.id)
  const denied = store.books.exportWorldInfo(1, saved.id, chat.id)
  assert.equal(denied.skipped, 1)
  assert.equal(denied.issues[0]?.reason, 'visibility')
  assert.equal(denied.book.entries[17], undefined)
})

test('World Info assigns only missing and colliding UIDs and never widens local restrictions or regex matching', (t) => {
  const { store } = setup(t)
  const saved = store.books.create(
    1,
    { name: 'Library' },
    {
      entries: [
        { content: 'NEW' },
        { content: 'FIRST', uid: 0, useProbability: false, probability: 30 },
        { content: 'SECOND', uid: 0 },
        { content: 'REGEX', uid: 1, use_regex: true, keys: ['red.*blue'], case_sensitive: true },
        { content: 'LITERAL', uid: 10, use_regex: false, keys: ['/red/i'] },
      ],
    },
  )
  const actor = store.characters.create({ name: 'Secret' })
  store.books.change(1, saved.id, 1, undefined, entrySchema.parse({ content: 'PRIVATE', characterIds: [actor.id] }))
  const result = store.books.exportWorldInfo(1, saved.id)
  assert.deepEqual(Object.keys(result.book.entries), ['0', '1', '2', '3'])
  assert.partialDeepStrictEqual(result.book.entries[0]!, { content: 'FIRST', useProbability: false, probability: 30 })
  assert.deepEqual(result.book.entries[1]?.key, ['/red.*blue/'])
  assert.equal(result.book.entries[2]?.content, 'NEW')
  assert.deepEqual(result.notices, ['uid'])
  assert.deepEqual(
    result.issues.map((e) => e.reason),
    ['regex', 'visibility'],
  )
  assert.equal(result.skipped, 2)
  assert.doesNotMatch(JSON.stringify(result.book), /PRIVATE|LITERAL|characterIds/)
})

test('A large download takes a read-only snapshot, validates its version and never returns a stale override', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'nobot-books-'))
  const store = new ChatStore(new DatabaseSync(join(dir, 'book.sqlite')))
  t.after(() => {
    store.close()
    rmSync(dir, { force: true, recursive: true })
  })
  const entries = Array.from({ length: 150 }, (_, uid) => ({ uid, key: ['signal'], content: `row ${uid}` }))
  const { id } = store.books.create(1, { name: 'Large' }, { entries })
  const signal = new AbortController().signal
  const pending = store.books.download(1, id, undefined, 'world-info', signal)
  const row = store.books.page(1, id, '', 0, 1).entries[0]!
  store.books.change(1, id, 1, row.id, entrySchema.parse({ content: 'revised' }))
  await assert.rejects(pending, { code: 'BOOK_CONFLICT' })
  for (const format of ['world-info', 'v3'] as const) {
    const download = await store.books.download(1, id, undefined, format, signal)
    assert.ok(download instanceof ArrayBuffer)
    assert.equal(new TextDecoder().decode(download), store.books.serialize(1, id, undefined, format))
  }
  await assert.rejects(store.books.download(1, id, undefined, 'v3', AbortSignal.abort()), { name: 'AbortError' })
  const chat = store.start(1, { actors: [], muted: [] })
  const linked = store.books.link(1, id, 2, chat.id, true)
  const hidden = store.books.change(1, id, linked.revision, row.id, undefined, chat.id)
  const scoped = store.books.download(1, id, chat.id, 'world-info', signal)
  store.remove(chat)
  assert.equal(store.books.list(1)[0]!.revision, hidden.revision)
  await assert.rejects(scoped, { code: 'BOOK_CONFLICT' })
})
