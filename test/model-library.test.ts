import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { createApp } from '../src/server/app.ts'
import { ModelLibrary, modelLibrarySchema } from '../src/storage/model-library.ts'
import { accountsFixture, client } from './accounts-fixture.ts'

test('Recents stay bounded while favorites, aliases and distinct connections persist independently', (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec(modelLibrarySchema)
  const library = new ModelLibrary(db)
  library.edit({ model: 'endpoint-a/vendor/main', favorite: true, alias: 'First' })
  library.edit({ model: 'endpoint-b/vendor/main', alias: 'Second' })
  library.use('endpoint-a/vendor/main')
  for (let i = 0; i < 24; i++) library.use(`compatible/${i}`)
  library.use('compatible/15')
  library.use('compatible/15')
  assert.equal(library.list().length, 14)
  assert.equal(library.list().filter((v) => v.recent).length, 12)
  assert.equal(library.list()[0]?.model, 'compatible/15')
  assert.equal(library.list().find((v) => v.favorite)?.alias, 'First')
  library.forgetEndpoint('endpoint-a')
  assert.equal(library.list().find((v) => v.alias)?.alias, 'Second')
  library.edit({ model: 'endpoint-b/vendor/main', alias: '' })
  assert.equal(library.list().length, 12)
})

test('Model aliases and favorites are per account and survive a workspace restart', async (t) => {
  const { admin, member, root, service } = await accountsFixture(t)
  const model = 'compatible/vendor/chat'
  const choice = { model, alias: 'My model', favorite: true }
  try {
    await admin.api('/app-settings', 'PATCH', { model })
    assert.deepEqual(await admin.api('/model-library', 'PATCH', choice), [{ ...choice, recent: true }])
    assert.deepEqual((await member.api('/providers')).library, [])
    assert.equal((await member.raw('/model-library', 'PATCH', { model })).status, 400)
    assert.equal((await member.raw('/model-library', 'PATCH', { model, alias: 'x'.repeat(61) })).status, 400)
    assert.equal((await member.raw('/model-library', 'PATCH', { model, alias: 'Name', apiKey: 'denied' })).status, 400)
    await member.api('/model-library', 'PATCH', { model, alias: 'Another model' })
    assert.equal((await member.api('/app-settings')).model, null)
    assert.equal((await admin.api('/providers')).library[0].alias, 'My model')
  } finally {
    await service.close()
  }
  const restarted = createApp({ root, pluginDir: join(root, 'extensions') })
  try {
    const owner = client(restarted)
    await owner.signIn('Owner')
    assert.deepEqual((await owner.api('/providers')).library, [{ ...choice, recent: true }])
  } finally {
    await restarted.close()
  }
})
