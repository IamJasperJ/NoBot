import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { type TestContext, test } from 'node:test'
import { Zip, ZipPassThrough, zipSync } from 'fflate'
import { maxBackupBytes, type TavernReport, tavernKinds, uploadChunkBytes } from '../shared/tavern-import.ts'
import { ChatStore } from '../src/chats/store.ts'
import { backupFiles } from '../src/imports/tavern/archive.ts'
import { runImport, selectItems } from '../src/imports/tavern/run.ts'
import { accountsFixture } from './accounts-fixture.ts'

const json = (object: unknown) => Buffer.from(JSON.stringify(object))
const file = (files: Record<string, Buffer>) => Buffer.from(zipSync(files, { level: 0 }))
const card = json({ name: 'Harbor', first_mes: 'Hello' })
const first = 'characters/Harbor.json'
const zip = file({ [first]: card })
const base = '/imports/tavern'
function catalog(t: TestContext) {
  const db = new DatabaseSync(':memory:')
  const store = new ChatStore(db)
  t.after(() => store.close())
  return { db, store }
}

test('Backup ZIP is root-scoped, bounded and validates checksums before accepting entries', () => {
  for (const path of [
    '../characters/1.json',
    'characters/../1.json',
    '/characters/test.json',
    'characters/a\\b.json',
    'characters/a:b.json',
  ]) {
    assert.throws(() => backupFiles(file({ [path]: card })), { code: 'BACKUP_INVALID' })
  }
  assert.throws(() => backupFiles(file({ [first]: card, [first.toLowerCase()]: card })), { code: 'BACKUP_INVALID' })
  assert.throws(() => backupFiles(file({ 'a/characters/1.json': card, 'b/characters/2.json': card })), {
    code: 'BACKUP_MULTIPLE',
  })
  assert.throws(() => backupFiles(file({ 'secrets.json': card, 'extensions/x/settings.json': card })), {
    code: 'BACKUP_EMPTY',
  })
  const forged = Buffer.from(zip)
  forged.writeUInt32LE(0xffffffff, forged.indexOf('PK\x01\x02') + 24)
  assert.throws(() => backupFiles(forged), { code: 'BACKUP_LIMIT' })
  const changed = Buffer.from(zip)
  changed[changed.indexOf(card)] = 0
  assert.throws(() => backupFiles(changed).files.get(first)!(), { code: 'BACKUP_INVALID' })
  const nested = backupFiles(file({ 'data/user/characters/Harbor.json': card, 'data/user/secrets.json': card }))
  assert.deepEqual([...nested.files.keys()], [first])
})

test('Duplicate files in a deselected category do not invalidate a different selection', (t) => {
  const { db, store } = catalog(t)
  const bytes = file({
    [first]: card,
    'characters/Same.json': card,
    'worlds/MyWorld.json': json({ entries: [{ content: 'Clue', constant: true }] }),
  })
  const report = runImport(db, store, bytes)
  assert.deepEqual(
    report.items.map((x) => x.status),
    ['ready', 'duplicate', 'ready'],
  )
  assert.equal(store.characters.list().length, 0)
  assert.equal(store.books.list(1).length, 0)
  const result = runImport(db, store, bytes, selectItems(report, ['books']))
  assert.equal(result.items.filter((x) => x.status === 'imported').length, 1)
  assert.equal(store.characters.list().length, 0)
  assert.equal(store.books.list(1).length, 1)
})

test('A conflict since the preview or an unexpected write failure rolls back the entire selection and receipts', (t) => {
  const { db, store } = catalog(t)
  const bytes = file({ [first]: card, 'characters/X.json': json({ name: 'X' }) })
  const selection = selectItems(runImport(db, store, bytes), tavernKinds)
  db.exec(
    "CREATE TEMP TRIGGER fail_import BEFORE INSERT ON characters WHEN NEW.name='X' BEGIN SELECT RAISE(ABORT,'failure'); END",
  )
  assert.throws(() => runImport(db, store, bytes, selection), /failure/)
  db.exec('DROP TRIGGER fail_import')
  assert.equal(store.characters.list().length, 0)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM import_receipts').get()?.n, 0)
  store.characters.create({ name: 'X', description: 'Keep me' })
  assert.throws(() => runImport(db, store, bytes, selection), { code: 'BACKUP_EXPIRED' })
  assert.deepEqual(
    store.characters.list().map((c) => c.name),
    ['X'],
  )
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM import_receipts').get()?.n, 0)
  const updated = runImport(db, store, bytes)
  assert.deepEqual(
    updated.items.map((i) => i.status),
    ['ready', 'conflict'],
  )
  assert.equal(store.characters.get(store.characters.list()[0]!.id).description, 'Keep me')
})

test('Account-scoped import tickets cannot be replayed or confirmed from another account', async (t) => {
  const { admin, member, service } = await accountsFixture(t)
  try {
    const headers = { 'content-type': 'application/zip' }
    const over = await admin.raw(`${base}/preview`, 'POST', zip, {
      ...headers,
      'content-length': String(maxBackupBytes + 1),
    })
    assert.equal(over.status, 413)
    const mismatch = await admin.raw(`${base}/preview`, 'POST', zip, { ...headers, 'content-length': '4' })
    assert.equal(mismatch.status, 413)
    const scan = await admin.raw(`${base}/preview`, 'POST', zip, headers)
    assert.equal(scan.status, 200)
    const { ticket } = (await scan.json()) as TavernReport
    const input = { ticket, kinds: ['characters'] }
    await member.api(`${base}/commit`, 'POST', input, 410)
    await admin.api(`${base}/commit`, 'POST', { ticket, kinds: ['attachments'] }, 400)
    assert.deepEqual(await admin.api('/characters'), [])
    const results = await Promise.all([
      admin.raw(`${base}/commit`, 'POST', input),
      admin.raw(`${base}/commit`, 'POST', input),
    ])
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 409])
    await admin.api(`${base}/commit`, 'POST', input, 410)
    assert.equal((await admin.api('/characters')).length, 1)
    assert.deepEqual(await member.api('/characters'), [])
    const other = await member.raw(`${base}/preview`, 'POST', zip, headers)
    const preview = (await other.json()) as TavernReport
    assert.equal(preview.items[0]!.status, 'ready')
    await member.api(`${base}/commit`, 'POST', { ...input, ticket: preview.ticket })
    assert.equal((await member.api('/characters')).length, 1)
    assert.notEqual((await admin.api('/characters'))[0].id, (await member.api('/characters'))[0].id)
  } finally {
    await service.close()
  }
})

test('An identical manually imported card can own a later chat without being replaced or rebound by name', (t) => {
  const { db, store } = catalog(t)
  const actor = store.characters.create(store.images.import(card))
  const input = file({
    [first]: card,
    'chats/Harbor/reunion.jsonl': json({ name: 'Harbor', is_user: false, mes: 'Old text' }),
  })
  const plan = runImport(db, store, input)
  assert.equal(plan.items[0]?.status, 'duplicate')
  const report = runImport(db, store, input, selectItems(plan, ['chats']))
  const chat = store.cursor(report.items.find((row) => row.kind === 'chats')!.chatId!)
  assert.equal(store.participants.list(chat, true)[0]?.characterId, actor.id)
  assert.equal(store.characters.list().length, 1)
  assert.deepEqual(store.characters.get(actor.id), actor)
})

test('A staged archive enforces account, length and position and cannot be extended after validation', async (t) => {
  const { admin, member, service } = await accountsFixture(t)
  try {
    const bytes = file({ [first]: card, 'user/images/unreferenced.jpg': Buffer.alloc(5 * 1024 * 1024) })
    const { ticket } = await admin.api(`${base}/uploads`, 'POST', { size: bytes.length }, 201)
    const path = `${base}/uploads/${ticket}`
    const start = bytes.subarray(0, uploadChunkBytes)
    await member.api(`${path}?offset=0`, 'PUT', start, 410)
    await admin.api(`${path}?offset=0`, 'PUT', start.subarray(1), 409)
    await admin.api(`${path}?offset=0`, 'PUT', bytes.subarray(0, uploadChunkBytes + 1), 413)
    const ack = await admin.api(`${path}?offset=0`, 'PUT', start)
    assert.equal(ack.offset, start.length)
    await admin.api(`${path}?offset=0`, 'PUT', start, 409)
    await admin.api(`${path}/preview`, 'POST', undefined, 409)
    const end = await admin.api(`${path}?offset=${ack.offset}`, 'PUT', bytes.subarray(start.length))
    assert.equal(end.offset, bytes.length)
    const preview = await admin.api(`${path}/preview`, 'POST')
    assert.equal(preview.items.length, 1)
    await admin.api(`${path}?offset=${bytes.length}`, 'PUT', start, 409)
    await admin.api(`${path}/preview`, 'POST', undefined, 409)
    assert.equal((await admin.api('/characters')).length, 0)
    const result = await admin.api(`${base}/commit`, 'POST', { ticket, kinds: ['characters'] })
    assert.equal(result.items[0].status, 'imported')
    assert.equal((await admin.api('/characters')).length, 1)
  } finally {
    await service.close()
  }
})

test('Streamed ZIP descriptors are checked against both the directory and the decoded member', () => {
  const chunks: Buffer[] = []
  const zip = new Zip((error, chunk) => {
    if (error) throw error
    chunks.push(Buffer.from(chunk))
  })
  const member = new ZipPassThrough(first)
  zip.add(member)
  member.push(card, true)
  zip.end()
  const bytes = Buffer.concat(chunks)
  assert.deepEqual(backupFiles(bytes).files.get(first)!(), card)
  const descriptor = bytes.indexOf(Buffer.from('504b0708', 'hex'))
  assert.ok(descriptor > 0)
  bytes.writeUInt32LE(0, descriptor + 8)
  assert.throws(() => backupFiles(bytes), { code: 'BACKUP_INVALID' })
})
