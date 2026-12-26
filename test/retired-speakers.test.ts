import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { cardImpact, removeCard } from '../src/characters/removal.ts'
import { ChatStore } from '../src/chats/store.ts'
import { initializeChatDatabase } from '../src/storage/schema.ts'

test('An existing library upgrades speaker checks once and remembers groups across roster changes', (t) => {
  const db = new DatabaseSync(':memory:')
  const store = new ChatStore(db)
  t.after(() => store.close())
  const a = store.characters.create({ name: 'A' })
  const b = store.characters.create({ name: 'B' })
  const group = store.start(1, { actors: [a.id, b.id], muted: [b.id] })
  store.start(1, { player: b.id, actors: [a.id], muted: [] })
  const former = store.start(1, { actors: [a.id, b.id], muted: [] })
  store.configure(former, {}, { player: null, actors: [a.id], muted: [] })
  const schema = () =>
    db
      .prepare(
        "SELECT name,sql FROM sqlite_schema WHERE name IN ('group_chats','retired_speakers','check_message_speaker') ORDER BY name",
      )
      .all()
  const original = schema()
  db.exec(`DROP TRIGGER check_message_speaker;
    DROP TABLE retired_speakers;
    DROP TABLE group_chats;
    CREATE TRIGGER check_message_speaker BEFORE INSERT ON messages
    WHEN NEW.speaker_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM chat_participants WHERE chat_id=NEW.chat_id AND id=NEW.speaker_id
    ) BEGIN SELECT RAISE(ABORT,'Unknown speaker'); END;`)
  initializeChatDatabase(db)
  assert.deepEqual(schema(), original)
  const groups = () =>
    db
      .prepare('SELECT chat_id FROM group_chats ORDER BY chat_id')
      .all()
      .map((r) => r.chat_id)
  assert.deepEqual(groups(), [group.id, former.id])
  store.configure(group, {}, { player: null, actors: [a.id], muted: [] })
  const version = () => db.prepare('PRAGMA schema_version').get()?.schema_version
  const before = version()
  initializeChatDatabase(db)
  assert.equal(version(), before)
  assert.deepEqual(groups(), [group.id, former.id])
})

test('Anonymous speaker IDs remain scoped to their own histories through forks and cannot be retried', async (t) => {
  const db = new DatabaseSync(':memory:')
  const store = new ChatStore(db)
  t.after(() => store.close())
  const a = store.characters.create({ name: 'Robin' })
  const b = store.characters.create({ name: 'Robin' })
  const base = store.start(1, { actors: [a.id], muted: [] })
  const group = store.configure(base, {}, { player: null, actors: [a.id, b.id], muted: [] })
  const [author, other] = store.participants.list(group)
  const asked = store.play.append(group, { kind: 'player', text: 'Hello' }).cursor
  const answer = store.play.append(asked, { kind: 'character', target: author!.id, text: 'First' }).cursor
  const second = store.play.append(answer, { kind: 'character', target: other!.id, text: 'Second' }).cursor
  const solo = store.configure(second, {}, { player: null, actors: [b.id], muted: [] })
  assert.ok(db.prepare('SELECT 1 FROM group_chats WHERE chat_id=?').get(solo.id))
  const deleted = removeCard(db, { id: a.id, ...cardImpact(db, a.id).preview, deleteDirect: true })
  const current = deleted.kept[0]!
  const fork = await store.files.fork(current)
  const again = await store.files.fork(fork)
  for (const chat of [current, fork, again]) {
    const [, first, last] = store.timeline.page(chat)
    assert.equal(first?.speakerName, 'Robin')
    assert.equal(first?.speakerId, author!.id)
    assert.equal(last?.speakerName, 'Robin')
    assert.notEqual(last?.speakerId, author!.id)
    if (chat !== current) assert.notEqual(last?.speakerId, other!.id)
    assert.throws(() => store.participants.speakers(chat, first!.id), { code: 'SPEAKER_UNAVAILABLE' })
    assert.equal(store.participants.speakers(chat, last!.id).assistant?.characterId, b.id)
  }
  const unrelated = store.start(1, { actors: [], muted: [] })
  assert.throws(
    () =>
      db
        .prepare("INSERT INTO messages(chat_id,speaker_id,role,content,created_at) VALUES(?,?,'assistant','x',1)")
        .run(unrelated.id, author!.id),
    /does not belong/,
  )
  const impact = cardImpact(db, b.id)
  assert.equal(impact.preview.direct, 0)
  assert.equal(impact.preview.chats, 3)
  for (const chat of [current, fork, again]) store.remove(chat)
  assert.deepEqual(db.prepare('SELECT * FROM retired_speakers').all(), [])
  assert.deepEqual(db.prepare('SELECT * FROM group_chats').all(), [])
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
})
