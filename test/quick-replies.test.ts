import assert from 'node:assert/strict'
import { test } from 'node:test'
import { accountsFixture } from './accounts-fixture.ts'

const root = '/quick-reply-sets'
const sets = {
  name: 'Guide',
  replies: [
    { label: 'Mood', text: '/setvar mood {{input}}' },
    { label: 'Speak', text: 'Hello {{char}}' },
  ],
}

test('Named quick replies are account-local copies. Only explicit execution can write to a chat', async (t) => {
  const { admin, member, service } = await accountsFixture(t)
  try {
    const created = await admin.api(root, 'POST', { ...sets, name: ' Guide ' }, 201)
    const path = `${root}/${created.id}`
    assert.deepEqual(await admin.api(root), [{ id: created.id, name: 'Guide', revision: 1, size: 2 }])
    assert.deepEqual(await member.api(root), [])
    assert.equal((await member.raw(path)).status, 400)
    await member.api(root, 'POST', sets, 201)
    await admin.api(root, 'POST', { ...sets, name: 'guide' }, 409)
    const copy = await admin.api(path)
    assert.deepEqual(copy.replies, sets.replies)
    const initial = await admin.api(
      '/worlds/1/chats',
      'POST',
      { roster: { actors: [], muted: [] }, options: { quickReplies: copy.replies } },
      201,
    )
    const chat = `/worlds/1/chats/${initial.id}`
    const changed = await admin.api(path, 'PUT', {
      name: 'New',
      revision: 1,
      replies: [{ label: 'Mood', text: '/send new' }],
    })
    assert.equal(changed.revision, 2)
    await admin.api(path, 'PUT', { ...sets, revision: 1 }, 409)
    await admin.api(path, 'DELETE', { revision: 1 }, 409)
    await member.api(path, 'DELETE', { revision: 2 }, 409)
    assert.deepEqual(await admin.api(path), changed)
    await admin.api(path, 'DELETE', { revision: 2 })
    assert.deepEqual(await admin.api(root), [])
    assert.equal((await member.api(root)).length, 1)
    const saved = await admin.api(chat)
    assert.deepEqual(saved.cursor, initial)
    assert.deepEqual(saved.options.quickReplies, sets.replies)
    assert.deepEqual(saved.messages, [])
    assert.deepEqual((await admin.api(`${chat}/variables`)).entries, [])
    await admin.api(`${chat}/commands`, 'POST', { quickReply: 'Mood', input: 'calm', revision: initial.revision })
    assert.equal((await admin.api(`${chat}/variables`)).entries[0].value, 'calm')
  } finally {
    await service.close()
  }
})

test('Set writes reject unsupported fields, conflicting names, empty or ambiguous templates and stale revisions', async (t) => {
  const { admin, service } = await accountsFixture(t)
  try {
    for (const invalid of [
      { name: ' ' },
      { name: 'a\nb' },
      { name: 'x'.repeat(81) },
      { replies: [] },
      {
        replies: [
          { label: 'a', text: 'ok' },
          { label: ' a ', text: 'conflict' },
        ],
      },
      { replies: [{ label: 'one', text: ' ' }] },
      { replies: Array.from({ length: 81 }, (_, i) => ({ label: String(i), text: 'text' })) },
      { autoRun: true },
      { replies: [{ ...sets.replies[0], script: 'never' }] },
    ])
      await admin.api(root, 'POST', { ...sets, ...invalid }, 400)
    assert.deepEqual(await admin.api(root), [])
    const first = await admin.api(root, 'POST', sets, 201)
    const second = await admin.api(root, 'POST', { ...sets, name: 'Different' }, 201)
    const path = `${root}/${second.id}`
    await admin.api(path, 'PUT', { ...sets, revision: 1 }, 409)
    assert.deepEqual(await admin.api(path), second)
    await admin.api(path, 'DELETE', {}, 400)
    assert.notEqual(first.id, second.id)
  } finally {
    await service.close()
  }
})
