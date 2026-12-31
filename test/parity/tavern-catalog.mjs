import '../setup.ts'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { zipSync } from 'fflate'
import { tavernKinds } from '../../shared/tavern-import.ts'
import { ChatStore } from '../../src/chats/store.ts'
import { runImport, selectItems } from '../../src/imports/tavern/run.ts'

// Read the installed reference assets in place. Never load a user's data directory.
test('The official SillyTavern 1.20.2 starter catalog imports with its sampling, avatar and quick reply settings', (t) => {
  const root = resolve(process.env.ST_REFERENCE_DIR ?? 'reference/package')
  assert.equal(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version, '1.20.2')
  const content = (path) => readFileSync(join(root, 'default/content', path))
  const preset = content('presets/openai/Default.json')
  const settings = content('settings.json')
  const replies = content('presets/quick-replies/Default.json')
  const world = content('Eldoria.json')
  const bytes = Buffer.from(
    zipSync({
      'settings.json': settings,
      'characters/default_Seraphina.png': content('default_Seraphina.png'),
      'User Avatars/user-default.png': content('user-default.png'),
      'OpenAI Settings/Default.json': preset,
      'QuickReplies/Default.json': replies,
      'worlds/Eldoria.json': world,
    }),
  )
  const db = new DatabaseSync(':memory:')
  const store = new ChatStore(db)
  t.after(() => store.close())
  const preview = runImport(db, store, bytes)
  assert.deepEqual(preview.items.map((row) => row.kind).sort(), [
    'books',
    'characters',
    'personas',
    'presets',
    'quickReplies',
  ])
  assert.equal(store.characters.list().length, 0)
  const result = runImport(db, store, bytes, selectItems(preview, tavernKinds))
  assert.ok(
    result.items.every((row) => row.status === 'imported'),
    JSON.stringify(result),
  )
  const config = JSON.parse(settings)
  const imported = store.characters.list()
  assert.equal(imported.length, 2)
  assert.ok(imported.find((card) => card.name === config.username)?.avatar)
  const { id } = store.prompts.list().find((row) => row.name === config.oai_settings.preset_settings_openai)
  const { preset: loaded } = store.prompts.get(id)
  const params = JSON.parse(preset)
  assert.equal(loaded.generation.temperature, params.temperature)
  assert.equal(loaded.generation.contextWindow, params.openai_max_context)
  assert.equal(loaded.generation.maxTokens, params.openai_max_tokens)
  assert.equal(loaded.scanDepth, config.world_info_settings.world_info_depth)
  assert.equal(store.books.list(1).find((row) => !row.cardId)?.count, Object.keys(JSON.parse(world).entries).length)
  const [{ id: template }] = store.quickReplies.list()
  assert.deepEqual(
    store.quickReplies.get(template).replies,
    JSON.parse(replies).quickReplySlots.map(({ label, mes }) => ({ label, text: mes })),
  )
  assert.ok(runImport(db, store, bytes).items.every((row) => row.status === 'duplicate'))
})
