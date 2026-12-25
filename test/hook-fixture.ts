import { DatabaseSync } from 'node:sqlite'
import type { TestContext } from 'node:test'
import { fauxProvider } from '@earendil-works/pi-ai'
import { ChatStore } from '../src/chats/store.ts'
import { models } from '../src/providers/models.ts'

export const model = 'deepseek/hooks'

export function setup(t: TestContext) {
  const db = new DatabaseSync(':memory:')
  const store = new ChatStore(db)
  const old = models.getProvider('deepseek')
  const key = process.env.DEEPSEEK_API_KEY
  const mock = fauxProvider({ provider: 'deepseek', models: [{ id: 'hooks' }] })
  process.env.DEEPSEEK_API_KEY = 'test-provider-key'
  models.setProvider(mock.provider)
  store.preferences.update({ model })
  const a = store.characters.create({ name: 'A', description: 'secret-a' })
  const b = store.characters.create({ name: 'B', description: 'secret-b' })
  const world = store.worlds.create('Test')
  for (const p of [a, b]) store.cast.add(world.id, p.id)
  const roster = { actors: [a.id, b.id], muted: [] }
  t.after(() => {
    if (old) models.setProvider(old)
    if (key === undefined) delete process.env.DEEPSEEK_API_KEY
    else process.env.DEEPSEEK_API_KEY = key
    store.close()
  })
  return { store, db, world, roster, mock, a, b }
}
