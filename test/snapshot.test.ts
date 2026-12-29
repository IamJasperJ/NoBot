import assert from 'node:assert/strict'
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { type TestContext, test } from 'node:test'
import { localReply } from '../src/chats/message.ts'
import { ChatStore } from '../src/chats/store.ts'
import { restoreSnapshot, saveSnapshot } from '../src/storage/snapshot.ts'

function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'nobot-snapshot-'))
  const db = new DatabaseSync(join(dir, 'nobot.sqlite'))
  const store = new ChatStore(db)
  t.after(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return { store, db, path: (name: string) => join(dir, name) }
}

test('A standalone WAL snapshot preserves unselected branches, excludes attached credentials and restores independently', async (t) => {
  const { db, store, path } = setup(t)
  db.prepare('ATTACH DATABASE ? AS auth').run(path('auth.sqlite'))
  db.exec("CREATE TABLE auth.oauth(secret TEXT);INSERT INTO auth.oauth VALUES('private-access-token')")
  const input = { role: 'user' as const, content: 'question', timestamp: 1 }
  const first = store.saveRound(undefined, input, [{ steps: [localReply('first choice')] }], 1)
  const second = store.saveRound(
    first,
    undefined,
    [{ steps: [localReply('second choice')] }],
    1,
    undefined,
    store.questionFor(first, first.leaf!),
  )
  const saved = await store.saveSnapshot(path('snapshot'))
  assert.equal(saved, path('snapshot/nobot.sqlite'))
  assert.deepEqual(readdirSync(path('snapshot')), ['nobot.sqlite'])
  if (process.platform !== 'win32') {
    assert.equal(statSync(path('snapshot')).mode & 0o777, 0o700)
    assert.equal(statSync(saved).mode & 0o777, 0o600)
  }
  const original = readFileSync(saved)
  assert.ok(!original.includes('private-access-token'))
  store.remove(second)
  const restored = await restoreSnapshot(path('snapshot'), path('restored'))
  const fresh = new ChatStore(new DatabaseSync(restored))
  try {
    const chat = fresh.cursor(second.id)
    assert.equal(chat.leaf, second.leaf)
    assert.deepEqual(
      fresh.alternatives(chat, chat.leaf!).map((x) => x.preview),
      ['first choice', 'second choice'],
    )
    fresh.edit(chat, chat.leaf!, 'changed')
  } finally {
    fresh.close()
  }
  assert.equal(store.timeline.list(1).length, 0)
  assert.deepEqual(readFileSync(saved), original)
  assert.deepEqual(readdirSync(path('snapshot')), ['nobot.sqlite'])
})

test('Snapshots refuse pending transactions, existing targets and racing writers without touching unrelated files', async (t) => {
  const { db, path } = setup(t)
  db.exec('BEGIN')
  try {
    await assert.rejects(saveSnapshot(db, path('pending')), { code: 'SNAPSHOT_IN_TRANSACTION' })
  } finally {
    db.exec('ROLLBACK')
  }
  assert.ok(!existsSync(path('pending')))
  const outcomes = await Promise.allSettled([saveSnapshot(db, path('copy')), saveSnapshot(db, path('copy'))])
  assert.equal(outcomes.filter((x) => x.status === 'fulfilled').length, 1)
  const source = path('copy/nobot.sqlite')
  writeFileSync(path('existing'), 'keep')
  for (const location of ['copy', 'existing']) {
    await assert.rejects(restoreSnapshot(source, path(location)), { code: 'EEXIST' })
  }
  assert.equal(readFileSync(path('existing'), 'utf8'), 'keep')
  if (process.platform !== 'win32') {
    symlinkSync(path('copy'), path('alias'), 'dir')
    await assert.rejects(saveSnapshot(db, path('alias')), { code: 'EEXIST' })
  }
})

test('Invalid files, credential databases, incompatible schemas and foreign key violations never publish a snapshot', async (t) => {
  const { db, path } = setup(t)
  const auth = new DatabaseSync(path('auth.sqlite'))
  try {
    auth.exec("CREATE TABLE oauth(token TEXT);INSERT INTO oauth VALUES('private-access-token')")
    await assert.rejects(saveSnapshot(auth, path('bad')), { code: 'SNAPSHOT_INVALID' })
    await assert.rejects(restoreSnapshot(path('auth.sqlite'), path('bad')), { code: 'SNAPSHOT_INVALID' })
  } finally {
    auth.close()
  }
  const file = await saveSnapshot(db, path('source'))
  writeFileSync(file, Buffer.from('broken'))
  await assert.rejects(restoreSnapshot(file, path('bad')), { code: 'SNAPSHOT_INVALID' })
  db.exec('CREATE TABLE unexpected(value TEXT)')
  await assert.rejects(saveSnapshot(db, path('bad')), { code: 'SNAPSHOT_INVALID' })
  assert.ok(!existsSync(path('bad')))
  db.exec('DROP TABLE unexpected;PRAGMA foreign_keys=OFF;INSERT INTO message_turns VALUES(999,1)')
  await assert.rejects(saveSnapshot(db, path('bad')), { code: 'SNAPSHOT_INVALID' })
  assert.ok(!existsSync(path('bad')))
})

test('Read indexes are rebuilt only on the staging copy without accepting an incompatible schema', async (t) => {
  const { db, path } = setup(t)
  db.exec('DROP INDEX character_profile')
  const file = await saveSnapshot(db, path('without-index'))
  assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='character_profile'").get(), undefined)
  const restored = new DatabaseSync(file, { readOnly: true })
  try {
    assert.ok(restored.prepare("SELECT 1 FROM sqlite_schema WHERE name='character_profile'").get())
  } finally {
    restored.close()
  }
  db.exec('CREATE INDEX character_profile ON characters(name)')
  await assert.rejects(saveSnapshot(db, path('wrong-index')), { code: 'SNAPSHOT_INVALID' })
})

test('A snapshot without greeting origins keeps old messages intact on restore', async (t) => {
  const { db, store, path } = setup(t)
  const actor = store.characters.create({ name: 'A', greeting: 'First', alternateGreetings: ['Next'] })
  const chat = store.start(1, { actors: [actor.id], muted: [] })
  db.exec('DROP TABLE message_greetings')
  const file = await saveSnapshot(db, path('old'))
  const restored = new ChatStore(new DatabaseSync(file))
  try {
    assert.equal(restored.timeline.page(chat)[0]?.content, 'First')
    assert.equal(restored.greetingOptions(chat, chat.leaf!), null)
    const next = restored.chooseGreeting(chat, 1)
    assert.equal(restored.greetingOptions(next, next.leaf!)?.current, 1)
    assert.equal(restored.history(chat)[0]!.content, 'First')
  } finally {
    restored.close()
  }
})
