import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { type TestContext, test } from 'node:test'
import { type ChatCursor, ChatStore } from '../src/chats/store.ts'
import { ChatSession } from '../src/runtime/session.ts'
import { createWorkspace } from '../src/server/workspace.ts'

function setup(t: TestContext) {
  const db = new DatabaseSync(':memory:')
  const store = new ChatStore(db)
  const app = createWorkspace(store)
  t.after(() => app.close())
  const ids = ['A', 'B', 'C'].map((name) => store.characters.create({ name }).id)
  const [a, b, c] = ids as [string, string, string]
  const request = (path: string, method = 'GET', body?: unknown) =>
    app.app.request(`http://localhost/api/worlds/${path}`, {
      method,
      headers: { 'content-type': 'application/json', 'x-nobot': '1' },
      body: JSON.stringify(body),
    })
  async function api<T>(path: string, method = 'GET', body?: unknown) {
    const res = await request(path, method, body)
    assert.ok(res.ok, `${method} ${path}: ${res.status}`)
    return res.json() as Promise<T>
  }
  const names = (chat: ChatCursor) =>
    store.participants
      .summary(chat)
      .filter((m) => m.controller === 'ai')
      .map((m) => m.data.name)
  return { db, store, a, b, c, request, api, names }
}

type Profile = ReturnType<ChatStore['groups']['get']>
type Summary = ReturnType<ChatStore['groups']['list']>

test('Converting a direct chat preserves the original selected path, bylines, participant IDs and alternate replies', async (t) => {
  const { store, a, b, c, api, request, names } = setup(t)
  const chat = await store.files.create(1, {
    roster: { actors: [a], muted: [], player: c },
    options: { title: 'Existing' },
    history: [
      { is_user: true, name: 'C', mes: 'Hello' },
      { is_user: false, name: 'A', mes: 'Hi', swipes: ['Hi', 'Welcome'], swipe_id: 0 },
    ]
      .map((m) => JSON.stringify(m))
      .join('\n'),
  })
  const before = store.history(chat)
  const member = store.participants.summary(chat).find((p) => p.characterId === a)!
  const url = `1/chats/${chat.id}`
  const patch = { revision: chat.revision, options: { mode: 'all' }, roster: { player: c, actors: [b, a], muted: [b] } }
  const updated = await api<ChatCursor>(url, 'PATCH', patch)
  assert.equal(updated.id, chat.id)
  assert.equal(updated.leaf, chat.leaf)
  assert.deepEqual(store.history(updated), before)
  assert.deepEqual(names(updated), ['B', 'A'])
  const group = store.groups.current(updated)!
  const profile = store.groups.get(1, group.id)
  assert.deepEqual(profile.actors, [b, a])
  assert.deepEqual(profile.muted, [b])
  assert.equal(profile.mode, 'all')
  assert.equal((await request(url, 'PATCH', patch)).status, 409)
  const single = store.configure(updated, {}, { player: c, actors: [b], muted: [] })
  assert.deepEqual(store.history(single), before)
  assert.equal(store.participants.speakers(single, single.leaf!).assistant?.id, member.id)
  const restored = store.configure(single, {}, { player: c, actors: [a, b], muted: [] })
  assert.equal(store.participants.summary(restored).find((p) => p.characterId === a)?.id, member.id)
  assert.equal(store.alternatives(restored, restored.leaf!).length, 2)
  assert.equal(store.groups.current(restored)?.id, group.id)
  assert.equal((await api<Summary>('1/groups')).length, 1)
  const fork = await store.files.fork(restored, restored.leaf!, 'Fork')
  assert.equal(store.groups.current(fork)?.id, group.id)
  assert.equal((await api<Summary>('1/groups'))[0]?.chats, 2)
  const ids = (await api<{ id: number }[]>(`1/chats?group=${group.id}`)).map((row) => row.id)
  assert.deepEqual(ids, [fork.id, chat.id])
  assert.equal((await request(`${url}/group`, 'POST', { revision: restored.revision })).status, 409)
})

test('Group profiles are versioned per world and changes only affect future chats', async (t) => {
  const { store, a, b, c, api, request, names, db } = setup(t)
  const root = '1/groups'
  const other = store.worlds.create('Other')
  const body = { name: 'Team', description: 'Example', actors: [a, b] }
  const profile = await api<Profile>(root, 'POST', body)
  const path = `${root}/${profile.id}`
  const foreign = `${other.id}/groups/${profile.id}`
  const begin = async (revision: number) => api<ChatCursor>(`${path}/chats`, 'POST', { revision })
  assert.equal((await request(foreign)).status, 400)
  assert.equal((await request(`${foreign}/chats`, 'POST', { revision: 1 })).status, 400)
  assert.equal((await request(`${other.id}/groups`, 'POST', body)).status, 400)
  assert.equal((await request(root, 'POST', { ...body, actors: [a, a] })).status, 400)
  assert.equal((await request(root, 'POST', { ...body, actors: [a] })).status, 400)
  const first = await begin(1)
  const firstWithMessage = store.play.append(first, { kind: 'player', text: 'Private to first' }).cursor
  const edits = {
    name: 'New team',
    description: 'second',
    actors: [c, a],
    muted: [c],
    mode: 'manual',
    allowSelfReplies: true,
  }
  const saved = await api<Profile>(path, 'PUT', { profile: edits, revision: 1 })
  assert.equal((await request(path, 'PUT', { profile: body, revision: 1 })).status, 409)
  assert.equal((await request(`${path}/chats`, 'POST', { revision: 1 })).status, 409)
  assert.equal((await request(path, 'DELETE', { revision: 1 })).status, 409)
  const second = await begin(saved.revision)
  assert.equal(store.options(second).title, 'New team')
  assert.equal(store.options(second).mode, 'manual')
  assert.equal(store.options(second).allowSelfReplies, true)
  assert.deepEqual(names(second), ['C', 'A'])
  assert.equal(store.participants.summary(second)[0]?.muted, true)
  assert.equal(store.history(second).length, 0)
  assert.equal(store.history(firstWithMessage).length, 1)
  assert.deepEqual(names(firstWithMessage), ['A', 'B'])
  assert.equal(store.options(firstWithMessage).mode, 'natural')
  assert.equal((await api<Summary>(`${root}?q=New`))[0]?.chats, 2)
  await api(path, 'DELETE', { revision: saved.revision })
  assert.equal(store.groups.current(second), null)
  assert.equal(store.groups.current(firstWithMessage), null)
  assert.equal(store.history(firstWithMessage)[0]?.content, 'Private to first')
  assert.deepEqual(names(second), ['C', 'A'])
  const attached = await api<ChatCursor>(`1/chats/${first.id}/group`, 'POST', { revision: firstWithMessage.revision })
  assert.ok(store.groups.current(attached))
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
})

test('Archived and removed characters never silently change the next group conversation', async (t) => {
  const { store, a, b, c, api, request, db } = setup(t)
  const world = store.worlds.create('Team')
  for (const id of [a, b, c]) store.cast.add(world.id, id)
  const group = store.groups.save(world.id, { name: 'Crew', actors: [a, b, c] })
  const path = `${world.id}/groups/${group.id}`
  store.characters.setArchived(b, true)
  assert.equal((await api<Profile>(path)).unavailable[0]?.id, b)
  assert.equal((await request(`${path}/chats`, 'POST', { revision: 1 })).status, 400)
  store.characters.setArchived(b, false)
  store.cast.remove(world.id, b)
  const remaining = await api<Profile>(path)
  assert.deepEqual(remaining.actors, [a, c])
  assert.equal(remaining.revision, 2)
  const chat = store.startGroup(world.id, group.id, remaining.revision)
  const impact = store.characters.removal(c).preview
  await store.files.removeCard({ id: c, updatedAt: impact.updatedAt, token: impact.token, deleteDirect: true }, [])
  const incomplete = await api<Profile>(path)
  assert.deepEqual(incomplete.actors, [a])
  assert.equal(incomplete.revision, 3)
  assert.equal((await request(`${path}/chats`, 'POST', { revision: 3 })).status, 400)
  assert.equal(store.groups.current(chat)?.id, group.id)
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
})

test('Group profiles select an avatar, favorite, tags, default persona and independent per-chat prompt settings', async (t) => {
  const { store, db, api, a, b, c, request } = setup(t)
  const avatar = store.images.add(
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    ),
  )
  const profile = {
    name: 'West',
    actors: [a, b],
    player: c,
    description: 'Never sent',
    avatar,
    favorite: true,
    tags: ['night', 'red', 'night'],
    scene: 'A new scene',
    generation: { cards: 'join', prefix: '<FIELDNAME> {{char}}: ', suffix: '!', autoDelay: 12, examples: 'A: first' },
  }
  const group = await api<Profile>('1/groups', 'POST', profile)
  const groupPath = `1/groups/${group.id}`
  assert.deepEqual(group.tags, ['night', 'red'])
  assert.equal(group.player, c)
  assert.equal((await api<Summary>('1/groups?favorite=true&q=red'))[0]!.avatar, avatar)
  await api('1/groups', 'POST', { name: 'Other', actors: [a, b] })
  assert.equal((await api<Summary>('1/groups?favorite=true')).length, 1)
  const current = store.startGroup(1, group.id, group.revision)
  assert.equal(store.options(current).scene, profile.scene)
  assert.deepEqual(store.options(current).groupGeneration, profile.generation)
  assert.equal(store.timeline.list(1)[0]?.groupAvatar, avatar)
  assert.equal(store.participants.summary(current).find((m) => m.controller === 'human')?.characterId, c)
  const edited = await api<Profile>(groupPath, 'PUT', {
    revision: group.revision,
    profile: { ...profile, scene: 'Scene two', player: null, generation: { autoDelay: 8 }, avatar: null },
  })
  const next = store.startGroup(1, edited.id, edited.revision)
  assert.equal(store.options(current).groupGeneration?.autoDelay, 12)
  assert.equal(store.options(next).groupGeneration?.autoDelay, 8)
  assert.equal(store.options(current).scene, 'A new scene')
  assert.equal(store.options(next).scene, 'Scene two')
  assert(!store.participants.summary(next).some((m) => m.controller === 'human'))
  const root = store.play.append(current, { kind: 'player', text: 'Chapter' }).cursor
  const fork = await store.files.fork(root, root.leaf!, 'Split')
  assert.deepEqual(store.options(fork).groupGeneration, profile.generation)
  store.groups.remove(1, edited.id, edited.revision)
  assert.equal(store.groups.current(fork), null)
  assert.deepEqual(store.options(fork).groupGeneration, profile.generation)
  for (const invalid of [
    { avatar: `/api/images/${'0'.repeat(64)}` },
    { avatar: 'https://example.invalid/image' },
    { player: a },
    { generation: { autoDelay: 0 } },
    { generation: { cards: 'invalid' } },
  ])
    assert.equal((await request('1/groups', 'POST', { ...profile, ...invalid })).status, 400)
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
})

test('An automatic profile keeps the original choice between a bound, absent or inherited persona', (t) => {
  const { store, a, b, c } = setup(t)
  const profileFor = (player?: string | null) => {
    const chat = store.start(1, { actors: [a, b], muted: [], player })
    return store.groups.get(1, store.groups.current(chat)!.id)
  }
  assert.equal(profileFor(null).player, null)
  assert.equal(profileFor().player, undefined)
  assert.equal(profileFor(c).player, c)
})

test('Join wrappers are applied once per visible field and no other private card enters a shared world', (t) => {
  const { store, a, b, c } = setup(t)
  store.characters.update(a, {
    description: 'A-secret',
    personality: 'A-mood',
    publicDescription: 'A-public',
    scenario: 'A-place',
  })
  store.characters.update(b, {
    description: 'B-secret',
    personality: 'B-mood',
    publicDescription: 'B-public',
    scenario: 'B-place',
  })
  const world = store.worlds.create('Restricted')
  store.cast.add(world.id, a)
  store.cast.add(world.id, b)
  assert.throws(() => store.groups.save(world.id, { name: 'Foreign', actors: [a, b], player: c }), {
    code: 'GROUP_ACTOR_UNAVAILABLE',
  })
  store.cast.add(world.id, c)
  function prompt(worldId: number, cards: 'join' | 'joinMuted' | 'swap') {
    const group = store.groups.save(worldId, {
      name: 'Party',
      description: 'Admin notes',
      actors: [a, b],
      muted: [b],
      player: c,
      generation: { cards, prefix: '[{{char}}|<FIELDNAME>|{{user}}]', suffix: '[/{{char}}]' },
    })
    const chat = store.startGroup(worldId, group.id, group.revision)
    const session = new ChatSession(store, chat)
    const target = session.participants.find((m) => m.characterId === a)!.id
    return session
      .preview('compatible/offline', { type: 'ask', text: 'Hi', target })
      .messages.map((m) => m.content)
      .join('\n')
  }
  const joined = prompt(1, 'joinMuted')
  assert.ok(joined.includes('[A|Description|C]A-secret[/A]\n[B|Description|C]B-secret[/B]'))
  assert.ok(joined.includes('[B|Personality|C]B-mood[/B]'))
  assert.ok(joined.includes('[B|Scenario|C]B-place[/B]'))
  assert.doesNotMatch(joined, /Admin notes/)
  assert.doesNotMatch(prompt(1, 'join'), /B-secret|B-public/)
  assert.doesNotMatch(prompt(1, 'swap'), /B-secret|B-public|\[A\|Description/)
  const shared = prompt(world.id, 'joinMuted')
  assert.match(shared, /B-public/)
  assert.doesNotMatch(shared, /B-secret|B-mood|B-place/)
})
