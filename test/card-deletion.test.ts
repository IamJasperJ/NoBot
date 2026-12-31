import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { type TestContext, test } from 'node:test'
import { fauxAssistantMessage as say } from '@earendil-works/pi-ai'
import { ChatStore } from '../src/chats/store.ts'
import { ChatSession } from '../src/runtime/session.ts'
import { createWorkspace } from '../src/server/workspace.ts'

type Preview = { name: string; updatedAt: number; token: string; direct: number }

function setup(t: TestContext, file = ':memory:') {
  const db = new DatabaseSync(file)
  const service = createWorkspace(new ChatStore(db))
  const { store, app } = service
  t.after(async () => {
    const mismatches = db.prepare('PRAGMA foreign_key_check').all()
    await service.close()
    assert.deepEqual(mismatches, [])
  })
  const path = (id: string) => `http://localhost/api/characters/${id}`
  async function preview(id: string) {
    const response = await app.request(`${path(id)}/removal`)
    assert.equal(response.status, 200)
    return (await response.json()) as Preview
  }
  function submit(id: string, { updatedAt, token }: Preview, deleteDirect: boolean) {
    return app.request(path(id), {
      method: 'DELETE',
      headers: { 'x-nobot': '1', 'content-type': 'application/json' },
      body: JSON.stringify({ updatedAt, token, deleteDirect }),
    })
  }
  async function remove(id: string, deleteDirect = false) {
    const response = await submit(id, await preview(id), deleteDirect)
    assert.equal(response.status, 200)
    const result = (await response.json()) as { ok: boolean; deletedChats: number[] }
    assert.equal(result.ok, true)
    return result.deletedChats
  }
  return { store, db, preview, submit, remove, jobs: service.jobs }
}

test('Permanently deleting a V3 card preserves speaker names and branches but removes its private state', async (t) => {
  const { db, store, remove } = setup(t)
  const actor = store.characters.create({
    name: 'Rin',
    v3: { group_only_greetings: [], assets: [{ type: 'icon', name: 'icon', uri: 'ccdefault:', ext: 'png' }] },
    extensions: {
      regex_scripts: [
        { scriptName: 'Rule', placement: [2], findRegex: '/one/g', replaceString: 'first', markdownOnly: true },
      ],
    },
  })
  assert.ok(db.prepare('SELECT 1 FROM character_assets WHERE character_id=?').get(actor.id))
  let chat = store.start(1, { actors: [actor.id], muted: [] })
  const speaker = store.participants.list(chat)[0]!
  const card = store.regex.list(chat).cards![0]!
  store.regex.selectCard(chat, 0, actor.id, card.fingerprint, [0])
  const shared = { name: 'weather', value: 'rain', characterId: null }
  chat = store.variables.update(chat, shared)
  chat = store.variables.update(chat, { name: 'secret', value: 'hidden', characterId: actor.id })
  const question = store.play.append(chat, { kind: 'player', text: 'hello' }).cursor
  const first = store.saveRound(question, undefined, [{ speaker, steps: [say('one')] }], 1)
  const second = store.saveRound(first, undefined, [{ speaker, steps: [say('two')] }], 1, undefined, question.leaf!)
  const events: string[] = []
  store.hooks.on('character.changed', (e) => events.push(e.change))
  assert.deepEqual(await remove(actor.id), [])
  assert.throws(() => store.characters.get(actor.id), { code: 'CHARACTER_NOT_FOUND' })
  assert.deepEqual(events, ['deleted'])
  assert.equal(db.prepare('SELECT 1 FROM character_assets WHERE character_id=?').get(actor.id), undefined)
  assert.equal(db.prepare('SELECT 1 FROM card_regex WHERE character_id=?').get(actor.id), undefined)
  const kept = store.cursor(chat.id, 1)
  assert.ok(kept.revision > second.revision)
  assert.equal(kept.leaf, second.leaf)
  assert.deepEqual(store.participants.list(kept), [])
  assert.deepEqual(store.variables.read(kept).entries, [shared])
  assert.deepEqual(
    store.alternatives(kept, kept.leaf!).map((m) => m.preview),
    ['one', 'two'],
  )
  const branch = store.switchTo(kept, first.leaf!).cursor
  assert.partialDeepStrictEqual(store.timeline.page(branch).at(-1), { content: 'one', speakerName: 'Rin' })
  const session = new ChatSession(store, branch)
  assert.throws(() => session.preview('compatible/demo', { type: 'retry', id: branch.leaf! }), {
    code: 'SPEAKER_UNAVAILABLE',
  })
  assert.throws(() => session.preview('compatible/demo', { type: 'continue' }), { code: 'SPEAKER_UNAVAILABLE' })
  const fork = await store.files.fork(branch)
  assert.equal(store.timeline.page(fork).at(-1)?.speakerName, 'Rin')
})

test('Deleting a persona clears defaults and world overrides without exposing restricted lore or removing locations', async (t) => {
  const { store, remove, preview } = setup(t)
  const actor = store.characters.create({ name: 'A' })
  const player = store.characters.create({ name: 'P' })
  const world = store.worlds.create('W').id
  store.cast.add(world, actor.id)
  store.cast.add(world, player.id)
  store.cast.update(world, player.id, { name: 'Local P' })
  store.preferences.update({ defaultPersona: player.id })
  for (const id of [1, world]) store.personas.bind(id, actor.id, player.id, 0)
  const chat = store.start(world, { actors: [actor.id], muted: [] })
  const original = store.play.append(chat, { kind: 'player', text: 'story' }).cursor
  const point = store.atlas.writePoint(original, { name: 'Door', x: 10, y: 10, detail: 'Paint', required: 0 })
  store.lore.add(world, [
    { constant: true, personaId: player.id, content: 'PRIVATE_PERSONA' },
    { constant: true, characterIds: [player.id], content: 'PRIVATE_ACTOR' },
  ])
  const prompt = () =>
    JSON.stringify(
      new ChatSession(store, store.cursor(chat.id, world)).preview('compatible/demo', { type: 'ask', text: 'go' })
        .messages,
    )
  assert.match(prompt(), /PRIVATE_PERSONA/)
  assert.equal((await preview(player.id)).direct, 0)
  assert.deepEqual(await remove(player.id, true), [])
  assert.equal(store.preferences.read().defaultPersona, null)
  for (const id of [1, world]) assert.equal(store.personas.get(id, actor.id).player, null)
  assert.deepEqual(
    store.cast.list(world).map((c) => c.id),
    [actor.id],
  )
  const kept = store.cursor(chat.id, world)
  assert.equal(store.timeline.page(kept)[0]?.speakerName, 'Local P')
  assert.equal(store.atlas.points(kept)[0]?.id, point)
  assert.doesNotMatch(prompt(), /PRIVATE_PERSONA|PRIVATE_ACTOR/)
})

test('Only explicit direct-chat deletion removes solo histories, never present or former groups', async (t) => {
  const { store, preview, remove } = setup(t)
  const a = store.characters.create({ name: 'A' })
  const b = store.characters.create({ name: 'B' })
  const solo = { actors: [a.id], player: null, muted: [] }
  const group = { ...solo, actors: [a.id, b.id] }
  const current = store.start(1, group, {}, 'current')
  const former = store.configure(store.start(1, group, {}, 'former'), {}, solo)
  const asPlayer = store.start(1, { actors: [b.id], player: a.id, muted: [] })
  const direct = store.start(1, solo, {}, 'direct')
  const plan = await preview(a.id)
  assert.partialDeepStrictEqual(plan, { name: 'A', direct: 1, updatedAt: a.updatedAt })
  assert.deepEqual(await remove(a.id, true), [direct.id])
  assert.equal(store.selectedChatId(1), null)
  assert.throws(() => store.cursor(direct.id, 1), { code: 'CHAT_NOT_FOUND' })
  for (const retained of [current, former, asPlayer]) {
    assert.equal(store.cursor(retained.id, 1).leaf, retained.leaf)
    assert.ok(store.participants.list(retained).every((p) => p.characterId !== a.id))
  }
  // Deleting A and then B must never reclassify the remaining group as a direct chat.
  await remove(b.id, true)
  assert.equal(store.cursor(current.id, 1).leaf, current.leaf)
  assert.equal(store.cursor(former.id, 1).leaf, former.leaf)
})

test('A stale confirmation cannot delete a changed card or newly associated chats', async (t) => {
  const { store, preview, submit } = setup(t)
  const card = store.characters.create({ name: 'A' })
  const before = await preview(card.id)
  store.characters.update(card.id, { name: 'B' })
  assert.equal((await submit(card.id, before, true)).status, 409)
  const plan = await preview(card.id)
  const added = store.start(1, { actors: [card.id], muted: [] }, {}, 'new')
  assert.equal((await submit(card.id, plan, true)).status, 409)
  assert.equal(store.characters.get(card.id).name, 'B')
  assert.equal(store.timeline.page(added)[0]?.content, 'new')
})

test('The card worker protects affected chats during deletion and preserves the remaining map', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'nobot-card-removal-'))
  const { store, db, jobs, preview } = setup(t, join(dir, 'chat.sqlite'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const world = store.worlds.create('W').id
  const a = store.characters.create({ name: 'A' })
  const b = store.characters.create({ name: 'B' })
  store.cast.add(world, a.id)
  store.cast.add(world, b.id)
  const other = store.start(world, { actors: [b.id], muted: [] })
  const group = store.start(world, { actors: [a.id, b.id], muted: [] }, {}, 'Group')
  const direct = store.start(world, { actors: [a.id], muted: [] }, {}, 'Direct')
  const image = store.images.add(Buffer.from('GIF89a')).split('/').at(-1)!
  store.mediaHolds.draft(image, direct.id)
  const survivingTicket = store.mediaHolds.draft(image, group.id)
  const { token, updatedAt } = await preview(a.id)
  const events: string[] = []
  store.hooks.on('chat.changed', (e) => events.push(`${e.chatId}/${e.change}`))
  const pending = store.files.removeCard({ id: a.id, token, updatedAt, deleteDirect: true }, [direct.id, group.id])
  for (const chat of [direct, group]) assert.throws(() => jobs.assertIdle(chat), { code: 'HISTORY_WRITE_BUSY' })
  jobs.assertIdle(other)
  await pending
  assert.deepEqual(
    db
      .prepare('SELECT ticket FROM draft_images')
      .all()
      .map((row) => row.ticket),
    [survivingTicket],
  )
  const kept = store.cursor(group.id, world)
  jobs.assertIdle(kept)
  assert.deepEqual(events.sort(), [`${direct.id}/deleted`, `${group.id}/participants`].sort())
  assert.throws(() => store.atlas.get(world, direct.id), { code: 'LOCATION_NOT_FOUND' })
  assert.equal(store.atlas.get(world, group.id).name, 'A、B')
  assert.deepEqual(
    store.participants.list(kept).map((p) => p.characterId),
    [b.id],
  )
  assert.equal(store.timeline.page(kept)[0]?.speakerName, 'A')
})
