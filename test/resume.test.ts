import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { type TestContext, test } from 'node:test'
import { fauxAssistantMessage as say } from '@earendil-works/pi-ai'
import type { Operation } from '../shared/generation.ts'
import { ChatStore } from '../src/chats/store.ts'
import type { resumeView } from '../src/server/chats.ts'
import { createWorkspace } from '../src/server/workspace.ts'
import { modelFixture } from './model-fixture.ts'

const install = modelFixture([{ id: 'mock' }])
function setup(t: TestContext) {
  const mock = install(t)
  const store = new ChatStore(new DatabaseSync(':memory:'))
  const service = createWorkspace(store)
  t.after(() => service.close())
  const actor = store.characters.create({ name: 'Reader', greeting: 'Intro' })
  const first = store.start(1, { actors: [actor.id], muted: [] }, { model: 'deepseek/mock' })
  const current = () => store.cursor(first.id, 1)
  async function turn(op: Operation, text: string) {
    mock.setResponses([say(text)])
    const job = service.jobs.start(current(), op)
    await job.finished
    assert.equal(job.state.phase, 'completed', job.state.error)
    return job.state.id
  }
  async function resume(id?: string) {
    const response = await service.app.request('http://localhost/api/resume', {
      headers: id ? { 'X-NoBot-Run': id } : {},
    })
    assert.equal(response.status, 200)
    return (await response.json()) as Awaited<ReturnType<typeof resumeView>>
  }
  return { store, turn, first, current, resume, service, actor }
}

test('A completed run can return only its committed tail, including an in-place continuation or a new swipe', async (t) => {
  const { turn, resume, first, current } = setup(t)
  const ask = await turn({ type: 'ask', text: 'Q' }, 'Answer')
  const added = await resume(ask)
  assert.deepEqual(added.delta, { revision: first.revision, leaf: first.leaf, count: 2, replace: false })
  assert.deepEqual(
    added.chat?.messages.map((m) => m.content),
    ['Q', 'Answer'],
  )
  assert.equal(added.chat?.messages[0]?.parentId, first.leaf)
  assert.equal((await resume()).chat?.messages.length, 3)
  const before = current()
  const more = await turn({ type: 'continue' }, ' continued')
  const changed = await resume(more)
  assert.deepEqual(changed.delta, { revision: before.revision, leaf: before.leaf, count: 1, replace: true })
  assert.equal(changed.chat?.messages.length, 1)
  assert.match(changed.chat!.messages[0]!.content, /Answer.*continued/s)
  assert.equal((await resume(ask)).delta, undefined)
  const previous = current()
  const swipe = await turn({ type: 'retry', id: previous.leaf! }, 'Variant')
  const selected = await resume(swipe)
  assert.equal(selected.delta?.replace, true)
  assert.notEqual(selected.chat?.cursor.leaf, previous.leaf)
  assert.deepEqual(
    selected.chat?.messages.map((m) => m.content),
    ['Variant'],
  )
  assert.deepEqual(
    (await resume()).chat?.messages.map((m) => m.content),
    ['Intro', 'Q', 'Variant'],
  )
})

test('A revision, display rule, chat or branch change cannot reuse a previous run receipt', async (t) => {
  const { store, turn, resume, first, current, actor } = setup(t)
  const receipt = await turn({ type: 'follow' }, 'First')
  assert.equal((await resume(receipt)).delta?.count, 1)
  store.edit(current(), first.leaf!, 'Opening', false)
  assert.equal((await resume(receipt)).delta, undefined)
  const next = await turn({ type: 'ask', text: 'Q' }, 'Next')
  store.regex.change(current(), 0, undefined, {
    name: 'Caption',
    pattern: 'Opening',
    flags: 'g',
    replacement: 'Edited',
    scope: 'display',
    role: 'both',
    priority: 0,
    enabled: true,
  })
  const page = await resume(next)
  assert.equal(page.delta, undefined)
  assert.equal(page.chat?.messages[0]?.displayContent, 'Edited')
  const other = store.start(1, { actors: [actor.id], muted: [] }, {})
  const alternate = await resume(next)
  assert.equal(alternate.chat?.cursor.id, other.id)
  assert.equal(alternate.delta, undefined)
  assert.equal(alternate.chat?.messages.length, 1)
})

test('Reading a character can validate its revision without decoding the card a second time', async (t) => {
  const { actor, service, store } = setup(t)
  const path = `http://localhost/api/characters/${actor.id}`
  const initial = await service.app.request(path)
  assert.equal(initial.status, 200)
  const tag = initial.headers.get('etag')
  assert.ok(tag)
  const spy = t.mock.method(store.characters, 'get')
  const read = () => service.app.request(path, { headers: { 'If-None-Match': tag } })
  const cached = await read()
  assert.equal(cached.status, 304)
  assert.equal(await cached.text(), '')
  assert.equal(spy.mock.callCount(), 0)
  store.characters.update(actor.id, { name: 'New name' })
  const update = await read()
  assert.equal(update.status, 200)
  assert.notEqual(update.headers.get('etag'), tag)
  assert.equal(((await update.json()) as typeof actor).name, 'New name')
})

test('Only the new tab follows the account default. Revision checks do not render unchanged history', async (t) => {
  const { service, store, first, actor, turn, current } = setup(t)
  const left = '1'.repeat(32)
  const right = '2'.repeat(32)
  const get = (tab: string, headers: Record<string, string> = {}) =>
    service.app.request('http://localhost/api/resume', { headers: { 'x-nobot-tab': tab, ...headers } })
  const read = async (tab: string, headers?: Record<string, string>) => {
    const response = await get(tab, headers)
    assert.equal(response.status, 200)
    return (await response.json()) as Awaited<ReturnType<typeof resumeView>>
  }
  const select = (tab: string, chat: number | null) =>
    service.app.request('http://localhost/api/worlds/1/select', {
      method: 'POST',
      headers: { 'x-nobot-tab': tab, 'content-type': 'application/json' },
      body: JSON.stringify({ chat }),
    })
  const initial = await get(left)
  const stamp = initial.headers.get('etag')
  assert.ok(stamp)
  const project = t.mock.method(store.timeline, 'pageSteps')
  assert.equal((await get(left, { 'if-none-match': stamp })).status, 304)
  assert.equal(project.mock.callCount(), 0)
  const second = store.start(1, { actors: [actor.id], muted: [] }, {})
  assert.equal((await read(right)).chat?.cursor.id, second.id)
  const id = await turn({ type: 'ask', text: 'Here' }, 'Left')
  const continued = await read(left, { 'x-nobot-run': id, 'if-none-match': stamp })
  assert.equal(continued.chat?.cursor.id, first.id)
  assert.equal(continued.delta?.count, 2)
  assert.equal((await get(left, { 'if-none-match': stamp })).status, 200)
  assert.equal((await read(right)).chat?.cursor.id, second.id)
  assert.equal((await select(left, second.id)).status, 200)
  assert.equal((await read(left)).chat?.cursor.id, second.id)
  assert.equal((await select(right, null)).status, 200)
  assert.equal((await read(right)).chat, null)
  assert.equal((await read(left)).chat?.cursor.id, second.id)
  assert.equal((await select(left, first.id)).status, 200)
  await store.files.remove(current(), { mode: 'chat' })
  assert.equal((await read(left)).chat, null)
  assert.equal((await read(right)).chat, null)
  const restored = await read('3'.repeat(32), { 'x-nobot-world': '1', 'x-nobot-chat': String(second.id) })
  assert.equal(restored.chat?.cursor.id, second.id)
  assert.equal(store.selectedChatId(1), null)
})

test('A view revision covers stars, profiles, regex and presets without advancing the write revision', async (t) => {
  const { service, store, actor, first, current } = setup(t)
  const headers = { 'X-NoBot-Tab': 'a'.repeat(32) }
  const read = (etag?: string) =>
    service.app.request('http://localhost/api/resume', {
      headers: etag ? { ...headers, 'if-none-match': etag } : headers,
    })
  const initial = await read()
  let tag = initial.headers.get('etag')!
  await initial.text()
  async function changed() {
    const result = await read(tag)
    assert.equal(result.status, 200)
    assert.notEqual(result.headers.get('etag'), tag)
    tag = result.headers.get('etag')!
    assert.equal((await read(tag)).status, 304)
    assert.equal(current().revision, first.revision)
    return ((await result.json()) as Awaited<ReturnType<typeof resumeView>>).chat!
  }
  store.timeline.setStar(first, first.leaf!, true)
  assert.equal((await changed()).messages[0]?.starred, true)
  store.regex.change(first, 0, undefined, {
    name: 'Caption',
    pattern: 'Intro',
    flags: 'g',
    replacement: 'Fresh',
    scope: 'display',
    role: 'both',
    priority: 0,
    enabled: true,
  })
  assert.equal((await changed()).messages[0]?.displayContent, 'Fresh')
  store.characters.update(actor.id, { name: 'Renamed' })
  assert.match(JSON.stringify((await changed()).members), /Renamed/)
  const preset = store.prompts.create({ ...store.prompts.get('tavern').preset, name: 'New' })
  await changed()
  store.prompts.update(preset.id, preset.revision, { ...preset.preset, name: 'Edited' })
  await changed()
})

test('A star changed during generation invalidates only the snapshot, not the model write', async (t) => {
  const { service, turn, store, first } = setup(t)
  const get = (headers: Record<string, string> = {}) => service.app.request('http://localhost/api/resume', { headers })
  const old = await get()
  const earlier = old.headers.get('etag')!
  await old.text()
  store.timeline.setStar(first, first.leaf!, true)
  const one = await turn({ type: 'ask', text: 'Go' }, 'One')
  const changed = (await (await get({ 'if-none-match': earlier, 'x-nobot-run': one })).json()) as Awaited<
    ReturnType<typeof resumeView>
  > & { stamp: string }
  assert.equal(changed.chat?.messages[0]?.starred, true)
  assert.equal(changed.delta, undefined)
  const two = await turn({ type: 'follow' }, 'Two')
  const recent = (await (await get({ 'if-none-match': `"${changed.stamp}"`, 'x-nobot-run': two })).json()) as Awaited<
    ReturnType<typeof resumeView>
  >
  assert.equal(recent.delta?.count, 1)
})
