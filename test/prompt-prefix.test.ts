import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { fauxAssistantMessage } from '@earendil-works/pi-ai'
import { ChatStore } from '../src/chats/store.ts'
import type { PromptReport } from '../src/prompt/compile.ts'
import { capturePrefix, decodeReport, encodeReport } from '../src/prompt/prefix.ts'
import { saveReports } from '../src/prompt/receipts.ts'
import { createVault } from '../src/providers/credentials.ts'
import { GenerationTrace } from '../src/runtime/diagnostics.ts'
import { ChatSession } from '../src/runtime/session.ts'
import { modelFixture } from './model-fixture.ts'

const install = modelFixture([{ id: 'prefix' }])

test('The server compares equal-length edits by request and never returns saved tags or unretained text', async (t) => {
  const db = new DatabaseSync(':memory:')
  const store = new ChatStore(db)
  t.after(() => store.close())
  const key = await store.catalog.vault.promptKey()
  function report(text: string, name?: string) {
    const record = { includedMessages: 1, trigger: 'normal' } as PromptReport
    capturePrefix(
      record,
      [
        { role: 'system', content: '', timestamp: 1 },
        { role: 'system', content: 'Fixed instruction', timestamp: 2 },
        { role: 'user', content: text, timestamp: Date.now(), name },
      ],
      key,
    )
    return record
  }
  const start = store.start(1, { actors: [], muted: [] })
  const a = store.play.append(start, { kind: 'narrator', text: 'A' }).cursor
  const b = store.play.append(a, { kind: 'narrator', text: 'B' }).cursor
  const split = store.switchTo(b, a.leaf!, false).cursor
  const c = store.play.append(split, { kind: 'narrator', text: 'C' }).cursor
  const prior = report('private-a')
  saveReports(db, a.id, a.leaf!, [prior])
  saveReports(db, b.id, b.leaf!, [report('private-b')])
  saveReports(db, c.id, c.leaf!, [report('private-b'), report('private-a'), report('private-a', 'Other')])
  const previous = (request: number) => store.reports(c, c.leaf!, true, request)[0]!
  assert.deepEqual(previous(1).prefixComparison, { shared: 1, before: 2, after: 2 })
  assert.deepEqual(previous(2).prefixComparison, { shared: 2, before: 2, after: 2 })
  assert.equal(previous(3).prefixComparison?.shared, 1)
  assert.equal(previous(4).prefixComparison, undefined)
  assert.deepEqual(store.reports(c, b.leaf!, true), [])
  assert.doesNotMatch(
    JSON.stringify([prior, previous(2), store.reports(c, c.leaf!)]),
    /private-|_prefix|Fixed instruction/,
  )
  assert.doesNotMatch(encodeReport(prior), /private-|Fixed instruction/)
  assert.equal(decodeReport('{"tokens":42}').prefixComparison, undefined)
})

test('Comparison keys survive reopening an account but are not shared with a different vault', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'nobot-prefix-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const record = {} as PromptReport
  async function sign(root: string) {
    const vault = createVault(root)
    try {
      capturePrefix(record, [], await vault.promptKey())
      return encodeReport(record)
    } finally {
      await vault.close()
    }
  }
  const initial = await sign(dir)
  assert.equal(await sign(dir), initial)
  assert.notEqual(await sign(join(dir, 'other')), initial)
})

test('Stage timings include setup and only count actual streamed output, separately for each request', (t) => {
  let now = 100
  t.mock.method(performance, 'now', () => now)
  const trace = new GenerationTrace()
  trace.request(1, 5)
  now += 15
  trace.dispatch()
  now += 20
  trace.response(200)
  now += 90
  trace.firstOutput()
  now += 7
  trace.firstOutput()
  trace.received(fauxAssistantMessage('Done'))
  assert.deepEqual(trace.snapshot().timing, { prepareMs: 15, loreMs: 5, waitMs: 110, receiveMs: 7 })
  now += 1000
  trace.request(2)
  now += 3
  trace.dispatch()
  now += 65
  trace.received(fauxAssistantMessage('Next'))
  assert.deepEqual(trace.snapshot().timing, { prepareMs: 3, loreMs: undefined, waitMs: 65, receiveMs: undefined })
})

test('Generation retains a private prefix comparison even when saving prompt text is disabled', async (t) => {
  const fake = install(t)
  const store = new ChatStore(new DatabaseSync(':memory:'))
  t.after(() => store.close())
  const start = store.start(1, { actors: [], muted: [] })
  const session = new ChatSession(store, start)
  fake.setResponses([fauxAssistantMessage('A'), fauxAssistantMessage('B')])
  await session.ask('deepseek/prefix', 'private-first')
  await session.ask('deepseek/prefix', 'private-second')
  const chat = session.currentChat!
  const prior = store.reports(chat, chat.leaf!, true)[0]!
  assert.ok(prior.prefixComparison)
  assert.ok(prior.timing)
  assert.doesNotMatch(JSON.stringify(prior), /private-first|_prefix/)
})
