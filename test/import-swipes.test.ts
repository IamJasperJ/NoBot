import './setup.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readChatFile } from '../src/play/exchange.ts'

function decode(row: Record<string, unknown>, swipes = true) {
  return readChatFile(
    [JSON.stringify({ chat_metadata: {} }), JSON.stringify({ is_user: false, name: 'Guide', ...row })].join('\n'),
    swipes,
  )
}

test('An interrupted swipe reuses an exact match and never invents or duplicates a visible selection', () => {
  for (const swipe_id of [-1, 2, 20]) {
    const {
      messages: [line],
      report,
    } = decode({ swipe_id, swipes: ['One', 'Two'], mes: 'Two', swipe_info: [{ send_date: 2 }, { send_date: 3 }] })
    assert.equal(line?.text, 'Two')
    assert.equal(line?.swipes?.selected, 1)
    assert.equal(line?.timestamp, 3)
    assert.deepEqual(
      line?.swipes?.items.map((s) => s.text),
      ['One', 'Two'],
    )
    assert.equal(report.repairedSwipes, 1)
  }
})

test('Explicit edits win. A missing slot cannot erase an existing answer or steal its metadata', () => {
  const row = {
    mes: 'New',
    swipes: ['Old', 'Other'],
    swipe_info: [
      { send_date: 3, extra: { tag: 'Old' } },
      { send_date: 4, extra: { tag: 'Other' } },
    ],
  }
  const edited = decode({ ...row, swipe_id: 0 }).messages[0]!
  assert.deepEqual(
    edited.swipes?.items.map((s) => s.text),
    ['New', 'Other'],
  )
  assert.equal(edited.swipes?.selected, 0)
  for (const swipe_id of [undefined, 2]) {
    const active = decode({ ...row, swipe_id }).messages[0]!
    assert.deepEqual(
      active.swipes?.items.map((s) => s.text),
      ['Old', 'Other', 'New'],
    )
    assert.equal(active.swipes?.selected, 2)
    assert.equal(active.metadata, undefined)
    assert.equal(active.swipes?.items[1]?.metadata?.extra?.tag, 'Other')
  }
})

test('Empty active reply restores its stored text or nearest completed option, even in linear mode', () => {
  const row = {
    swipes: ['', 'First', '', 'Second'],
    swipe_info: [null, { extra: { mood: 'bright' }, send_date: 11 }, null, { send_date: 12 }],
    mes: '',
    extra: { mood: 'pending' },
  }
  for (const swipe_id of [1, 2]) {
    const {
      messages: [line],
      report,
    } = decode({ ...row, swipe_id })
    assert.equal(line?.text, 'First')
    assert.deepEqual(
      line?.swipes?.items.map((s) => s.text),
      ['First', 'Second'],
    )
    assert.equal(line?.swipes?.selected, 0)
    assert.equal(line?.metadata?.extra?.mood, 'bright')
    assert.equal(line?.timestamp, 11)
    assert.equal(report.repairedSwipes, 1)
    assert.equal(report.emptySwipes, 2)
  }
  const archived = decode({ ...row, swipe_id: 4 }, false).messages[0]!
  assert.equal(archived.text, 'Second')
  assert.equal(archived.timestamp, 12)
  assert.equal(archived.swipes, undefined)
})

test('ST blank model replies are counted, while ambiguous malformed messages and foreign documents remain strict', () => {
  const body = [
    { is_user: true, mes: 'Hi' },
    { is_user: false, mes: '', swipes: [''] },
    { is_user: false, mes: 'Done' },
  ]
  const restored = readChatFile(body.map((row) => JSON.stringify(row)).join('\n'))
  assert.deepEqual(
    restored.messages.map((m) => m.text),
    ['Hi', 'Done'],
  )
  assert.equal(restored.report.emptyMessages, 1)
  assert.throws(() => readChatFile(JSON.stringify({ is_user: false, name: 'A' })), { code: 'INCOMPLETE_CHAT_MESSAGE' })
  assert.throws(() => readChatFile(JSON.stringify({ messages: [{ msg: 'ok' }, { msg: '' }] })), {
    code: 'INCOMPLETE_CHAT_MESSAGE',
  })
  assert.throws(() => readChatFile(JSON.stringify({ role: 'assistant', mes: '', swipes: ['ok'] })), {
    code: 'INCOMPLETE_CHAT_MESSAGE',
  })
})
