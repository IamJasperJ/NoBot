import { DatabaseSync } from 'node:sqlite'
import type { TestContext } from 'node:test'
import { ChatStore } from '../src/chats/store.ts'
import { modelFixture } from './model-fixture.ts'

const installModel = modelFixture([{ id: 'hooks' }])

export const model = 'deepseek/hooks'

export function setup(t: TestContext) {
  const db = new DatabaseSync(':memory:')
  const store = new ChatStore(db)
  const mock = installModel(t)
  store.preferences.update({ model })
  const a = store.characters.create({ name: 'A', description: 'secret-a' })
  const b = store.characters.create({ name: 'B', description: 'secret-b' })
  const world = store.worlds.create('Test')
  for (const p of [a, b]) store.cast.add(world.id, p.id)
  const roster = { actors: [a.id, b.id], muted: [] }
  t.after(() => store.close())
  return { store, db, world, roster, mock, a, b }
}
