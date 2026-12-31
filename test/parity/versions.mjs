import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { ChatStore } from '../../src/chats/store.ts'

// Each worker opens the exact file written by the other runtime, including the SQLite journal.
const [, , mode, path] = process.argv
if (mode === 'save' || mode === 'restore') {
  const db = new DatabaseSync(path)
  const store = new ChatStore(db)
  try {
    if (mode === 'save') {
      const actor = store.characters.create({ name: 'Guide', greeting: 'Welcome' })
      const chat = store.start(1, { actors: [actor.id], muted: [] }, {})
      store.saveVersion(store.variables.update(chat, { characterId: null, name: 'coins', value: '9' }))
    } else {
      const version = Number(db.prepare('SELECT id FROM chat_versions').get().id)
      const copy = await store.files.restore({ world: 1, version, title: 'Restored' })
      assert.equal(store.timeline.page(copy)[0].content, 'Welcome')
      assert.equal(store.variables.values(copy, null).coins, '9')
      assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
    }
  } finally {
    store.close()
  }
} else {
  const runtimes = process.argv.slice(2).map((file) => resolve(file))
  assert.equal(runtimes.length, 2, 'Pass two Node executable paths')
  for (const [writer, reader] of [runtimes, runtimes.toReversed()]) {
    test(`Save with ${writer}, restore with ${reader}`, (t) => {
      const root = mkdtempSync(join(tmpdir(), 'nobot-versions-'))
      t.after(() => rmSync(root, { recursive: true, force: true }))
      for (const [binary, step] of [
        [writer, 'save'],
        [reader, 'restore'],
      ]) {
        const env = { ...process.env }
        delete env.NODE_TEST_CONTEXT
        execFileSync(
          binary,
          ['--import', './test/setup.ts', fileURLToPath(import.meta.url), step, join(root, 'chat.sqlite')],
          { env, timeout: 30000 },
        )
      }
    })
  }
}
