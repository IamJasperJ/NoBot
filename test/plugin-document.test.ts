import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import type { ResourceRequest } from '../shared/plugins.ts'
import { ChatStore } from '../src/chats/store.ts'
import { createWorkspace } from '../src/server/workspace.ts'

const manifest = {
  apiVersion: 1,
  id: 'documents',
  version: '1',
  name: 'Documents',
  settings: [{ key: 'file', type: 'text', label: 'File', default: 'Active.txt' }],
  resources: { document: 'file', file: { extension: '.txt', label: 'File' } },
}

test('The host protects the committed document even if the resource handler accepts every mutation', async (t) => {
  const workspace = createWorkspace(new ChatStore(new DatabaseSync(':memory:')))
  t.after(() => workspace.close())
  const { plugins, app } = workspace
  const calls: string[] = []
  await plugins.register(manifest, () => ({
    activate({ resource }) {
      resource(({ op }) => {
        calls.push(op)
        return {}
      })
    },
  }))
  const call = (data: ResourceRequest) =>
    app.request('http://localhost/api/plugins/documents/resources', {
      method: 'POST',
      headers: { 'x-nobot': '1', 'content-type': 'application/json' },
      body: JSON.stringify(data),
    })
  await plugins.update('documents', { enabled: true, revision: 0, values: {} })
  const rename = { op: 'rename' as const, previous: 'Active.txt', name: 'New.txt', version: 'v1' }
  const remove = { op: 'remove' as const, name: 'active.TXT', version: 'v1' }
  assert.equal((await call(rename)).status, 409)
  assert.equal((await call(remove)).status, 409)
  assert.deepEqual(calls, [])
  assert.equal((await call({ op: 'write', name: 'Copy.txt', text: 'draft' })).status, 200)
  await plugins.update('documents', { enabled: true, revision: 1, values: { file: 'Copy.txt' } })
  assert.equal((await call(rename)).status, 200)
  assert.equal((await call({ ...remove, name: 'Copy.txt' })).status, 409)
  assert.deepEqual(calls, ['write', 'rename'])
})

test('Document mutations and configuration swaps exclude each other per plugin and leave reads available', async (t) => {
  const workspace = createWorkspace(new ChatStore(new DatabaseSync(':memory:')))
  t.after(() => workspace.close())
  const { plugins } = workspace
  const activated = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  const signal = new AbortController().signal
  const change = { enabled: true, revision: 1, values: { file: 'New.txt' } }
  for (const id of ['documents', 'independent']) {
    await plugins.register({ ...manifest, id }, () => ({
      async activate({ resource, config }) {
        if (config.file === 'New.txt') {
          activated.resolve()
          await resume.promise
        }
        resource(async ({ op }) => {
          if (op === 'write') {
            started.resolve()
            await finish.promise
          }
          return { message: op }
        })
      },
    }))
    await plugins.update(id, { enabled: true, revision: 0, values: {} })
  }
  const rename = { op: 'rename' as const, previous: 'New.txt', name: 'Next.txt', version: 'v1' }
  const writing = plugins.resource('documents', { op: 'write', name: 'New.txt', text: 'draft' }, signal)
  try {
    await started.promise
    await assert.rejects(plugins.update('documents', change), { code: 'PLUGIN_BUSY' })
    await assert.rejects(plugins.resource('documents', rename, signal), { code: 'PLUGIN_BUSY' })
    assert.equal((await plugins.resource('documents', { op: 'list' }, signal)).message, 'list')
    assert.equal((await plugins.resource('independent', rename, signal)).message, 'rename')
  } finally {
    finish.resolve()
  }
  await writing
  const saving = plugins.update('documents', change)
  try {
    await activated.promise
    await assert.rejects(plugins.resource('documents', rename, signal), { code: 'PLUGIN_BUSY' })
  } finally {
    resume.resolve()
  }
  await saving
  await assert.rejects(plugins.resource('documents', rename, signal), { code: 'PLUGIN_DOCUMENT_IN_USE' })
})
