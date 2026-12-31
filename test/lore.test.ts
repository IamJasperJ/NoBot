import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { type TestContext, test } from 'node:test'
import { fauxProvider } from '@earendil-works/pi-ai'
import { ChatStore } from '../src/chats/store.ts'
import { activateLore, activationSteps, type Candidate, insertionOrder } from '../src/lore/activation.ts'
import { type LoreSettings, loreBudget, loreSettings } from '../src/lore/settings.ts'
import { entrySchema, readBook } from '../src/lore/store.ts'
import { LoreVectorIndex } from '../src/lore/vectors.ts'
import { importPreset } from '../src/prompt/import.ts'
import { runSteps } from '../src/prompt/work.ts'
import { endpointInput } from '../src/providers/endpoints.ts'
import { models } from '../src/providers/models.ts'
import { ChatSession } from '../src/runtime/session.ts'

// Use native SillyTavern fields to test activation order separately from insertion order.
function scan(entries: object[], recent = ['rain'], settings: Partial<LoreSettings> = {}, trigger = 'normal') {
  const candidates = readBook({ entries }).map((entry, i) => ({ key: String(i + 1), entry, source: 'world' as const }))
  assert.equal(candidates.length, entries.length)
  return activateLore(candidates, {
    settings: loreSettings.parse(settings),
    recent,
    maxContext: 4096,
    trigger,
    turn: recent.length,
    previous: new Map(),
    random: () => 0.25,
    expand: (value) => value,
  })
}
const ids = (result: ReturnType<typeof scan>) => result.accepted.map((a) => a.key)

test('Tavern defaults support whole words, regexes, entry overrides, and all four secondary key rules', () => {
  const defaults = loreSettings.parse({})
  assert.equal(loreBudget(defaults, 4096), 1024)
  assert.equal(loreBudget({ ...defaults, loreBudget: 100 }, 4096), 100)
  const raw = { content: 'hit', key: ['rain'] }
  const entries = [
    raw,
    { ...raw, caseSensitive: true },
    { ...raw, key: ['/r[a-z]+/i'] },
    { ...raw, key: ['/RAIN/'] },
    { ...raw, key: ['/rain/'] },
    { ...raw, key: ['/rain/gi'] },
  ]
  assert.deepEqual(ids(scan(entries, ['RAIN'])), ['1', '3', '4', '6'])
  assert.deepEqual(ids(scan([raw, { ...raw, matchWholeWords: false }], ['rainbow'])), ['2'])
  assert.deepEqual(ids(scan([raw, { ...raw, scanDepth: 3 }, { ...raw, scanDepth: 0 }], ['rain', 'dry', 'snow'])), ['2'])
  const secondary = [0, 1, 2, 3].map((selectiveLogic) => ({
    ...raw,
    keysecondary: ['snow', 'hot'],
    selective: true,
    selectiveLogic,
  }))
  assert.deepEqual(ids(scan(secondary, ['snow rain'])), ['1', '2'])
  assert.deepEqual(ids(scan(secondary, ['snow hot rain'])), ['1', '4'])
  assert.deepEqual(ids(scan(secondary)), ['2', '3'])
  const { preset } = importPreset({
    prompts: [],
    world_info_settings: {
      world_info_depth: 4,
      world_info_character_strategy: 2,
      world_info_match_whole_words: false,
      world_info_budget: 10,
      world_info_budget_cap: 512,
    },
  })
  assert.equal(preset.scanDepth, 4)
  assert.equal(preset.characterStrategy, 'globalFirst')
  assert.equal(preset.matchWholeWords, false)
  assert.equal(loreBudget(preset, 4096), 410)
})

test('Recursive scans retain secondary keys and regexes beyond 64 entries and stop on cycles', () => {
  const chain = Array.from({ length: 100 }, (_, i) => ({ key: [`term${i}`], content: `term${i + 1}` }))
  const entries = [
    ...chain,
    { key: ['term0'], keysecondary: ['term70'], selective: true, content: 'late' },
    { key: ['/term8[5-9]/'], content: 'regex' },
    { key: ['term100'], content: 'term0' },
  ]
  assert.equal(scan(entries, ['term0']).accepted.length, 103)
  assert.deepEqual(ids(scan(entries, ['term0'], { recursion: 2 })), ['1', '2'])
  assert.deepEqual(ids(scan(entries, ['term0'], { recursive: false })), ['1'])
  const delayed = [
    { key: ['rain'], content: 'start' },
    ...[2, 5, 3].map((delayUntilRecursion) => ({ constant: true, content: 'repeat', delayUntilRecursion })),
  ]
  assert.deepEqual(ids(scan(delayed)), ['1', '2', '4', '3'])
  const min = [
    { key: ['rain'], content: 'cloud' },
    { key: ['cloud'], content: 'done' },
  ]
  assert.deepEqual(ids(scan(min, ['rain', 'sun', 'dust'], { minActivations: 2, minActivationDepth: 2 })), ['1', '2'])
})

test('Inclusion groups use scores, overrides, and weights and stay exclusive during recursion', () => {
  const group = { group: 'same', constant: true, content: 'hit' }
  assert.deepEqual(ids(scan([2, 90, 8].map((groupWeight) => ({ ...group, groupWeight })))), ['2'])
  assert.deepEqual(ids(scan([500, 10, 20].map((order, i) => ({ ...group, groupOverride: i > 0, order })))), ['3'])
  const ranked = [['rain'], ['rain', 'snow'], ['rain', 'snow', 'wind']].map((key) => ({
    key,
    group: 'same',
    content: 'hit',
  }))
  assert.deepEqual(ids(scan(ranked, ['rain wind snow'], { useGroupScoring: true })), ['3'])
  assert.deepEqual(
    ids(
      scan([
        { ...group, content: 'snow' },
        { group: 'same', key: ['snow'], content: 'no' },
        { key: ['snow'], content: 'yes' },
      ]),
    ),
    ['1', '3'],
  )
  const filtered = scan([
    { ...group, group: '', probability: 10 },
    { ...group, group: '', probability: 30 },
    { ...group, group: '', probability: 0, useProbability: false },
  ])
  assert.deepEqual(ids(filtered), ['2', '3'])
})

test('Entries with identical content activate independently and exemptions survive budget exhaustion', () => {
  const constant = { constant: true, content: 'xx' }
  const entries = [
    { ...constant, order: 20 },
    { ...constant, order: 10 },
    { ...constant, order: 300 },
    { ...constant, order: 20 },
  ]
  const result = scan(entries)
  assert.deepEqual(ids(result), ['3', '1', '4', '2'])
  assert.deepEqual(
    insertionOrder(result.accepted).map((a) => a.key),
    ['2', '4', '1', '3'],
  )
  assert.deepEqual(
    ids(scan([constant, constant, constant, { ...constant, ignoreBudget: true }], ['rain'], { loreBudget: 3 })),
    ['1', '4'],
  )
  assert.deepEqual(
    scan([{ content: '@@activate\nA' }, { content: '@@dont_activate\nB', constant: true }]).accepted.map((a) => a.text),
    ['A'],
  )
  const mixed: Candidate[] = (['world', 'character', 'chat', 'persona'] as const).map((source, i) => ({
    key: source,
    source,
    entry: entrySchema.parse({ ...constant, priority: 100 - i }),
  }))
  for (const characterStrategy of ['characterFirst', 'globalFirst', 'evenly'] as const) {
    const active = activateLore(mixed, {
      settings: loreSettings.parse({ characterStrategy }),
      recent: [],
      trigger: 'normal',
      turn: 1,
      previous: new Map(),
      maxContext: 4096,
      expand: (s) => s,
    })
    assert.deepEqual(ids(active), [
      'chat',
      'persona',
      ...(characterStrategy === 'characterFirst' ? ['character', 'world'] : ['world', 'character']),
    ])
  }
})

test('Unknown filters on imported lore cannot expose restricted entries', () => {
  const restricted = { constant: true, content: '不可见' }
  assert.deepEqual(
    readBook({
      entries: [
        { ...restricted, characterFilter: { names: ['A'] }, extensions: { characterFilter: [] } },
        { ...restricted, characterIds: ['A'], extensions: { characterIds: [] } },
        { ...restricted, personaId: 'A' },
        { ...restricted, characterFilterNames: ['A'] },
        { ...restricted, extensions: { characterFilterTags: ['private'] } },
        { ...restricted, extensions: { character_filter: { tags: ['a'] } } },
      ],
    }),
    [],
  )
})

const model = 'deepseek/world-info'
function setup(t: TestContext) {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  const old = models.getProvider('deepseek')
  const fake = fauxProvider({ provider: 'deepseek', models: [{ id: 'world-info' }] })
  models.setProvider(fake.provider)
  t.after(() => {
    if (old) models.setProvider(old)
    store.close()
  })
  const a = store.characters.create({ name: 'Ana', description: 'lilac', creatorNotes: 'editor-only' })
  const b = store.characters.create({ name: 'Bee', description: 'blue' })
  const player = store.characters.create({
    name: 'Lin',
    description: 'private-profile',
    publicDescription: 'public-profile',
  })
  const world = store.worlds.create('A')
  for (const p of [a, b, player]) store.cast.add(world.id, p.id)
  return { store, a, b, world, player, roster: { player: player.id, actors: [a.id], muted: [] } }
}

test('Visibility limits apply before grouping, recursion, vector search, and outlet expansion', (t) => {
  const { store, a, b, world, roster, player } = setup(t)
  const other = store.worlds.create('B')
  store.cast.add(other.id, a.id)
  const seen: string[] = []
  store.lore.vectors = new LoreVectorIndex((s) => {
    seen.push(s)
    return [1]
  })
  const definition = store.prompts.get('world').preset
  definition.prompts.find((p) => p.identifier === 'main')!.content = 'Result: {{outlet::door}}'
  const promptPreset = store.prompts.create(definition).id
  const chat = store.start(world.id, { ...roster, actors: [a.id, b.id] }, { promptPreset })
  const remote = store.start(other.id, { actors: [a.id], muted: [] }, { promptPreset })
  store.lore.add(world.id, [
    { vectorized: true, characterIds: [a.id], content: 'CODE', position: 'outlet', outletName: 'door' },
    { keys: ['CODE'], content: 'CHAIN' },
    { keys: ['private-profile'], matchPersonaDescription: true, content: 'leaked' },
    { keys: ['public-profile'], matchPersonaDescription: true, content: 'public-hit' },
    { keys: ['lilac'], matchCharacterDescription: true, content: 'profile-hit' },
    { keys: ['editor-only'], matchCreatorNotes: true, content: 'author-hit' },
    { personaId: player.id, constant: true, content: 'bound' },
    { constant: true, characterIds: [a.id], group: 'g', groupOverride: true, content: 'private-choice' },
    { constant: true, group: 'g', content: 'public-choice' },
  ])
  const session = new ChatSession(store, chat)
  const ask = (id: string) =>
    session
      .preview(model, { type: 'ask', text: 'test', target: session.participants.find((p) => p.characterId === id)!.id })
      .messages.map((m) => m.content)
      .join('\n')
  const first = ask(a.id)
  assert.match(first, /Result: CODE/)
  for (const s of ['CHAIN', 'public-hit', 'profile-hit', 'author-hit', 'bound', 'private-choice'])
    assert.ok(first.includes(s), `Expected the first prompt to contain ${JSON.stringify(s)}.`)
  assert.doesNotMatch(first, /public-choice|leaked|editor-only/)
  seen.length = 0
  const second = ask(b.id)
  assert.match(second, /public-choice/)
  assert.doesNotMatch(second, /CODE|CHAIN|profile-hit|author-hit|private-choice|leaked/)
  assert.deepEqual(seen, [])
  const otherChat = store.start(world.id, { ...roster, player: null })
  assert.doesNotMatch(
    JSON.stringify(new ChatSession(store, otherChat).preview(model, { type: 'ask', text: 'test' }).messages),
    /bound/,
  )
  assert.doesNotMatch(
    JSON.stringify(new ChatSession(store, remote).preview(model, { type: 'ask', text: 'test' }).messages),
    /CODE|CHAIN|private-choice|public-choice|bound/,
  )
})

test('Deeper lore scans preserve the history limit in the model request', (t) => {
  const { store, roster } = setup(t)
  let chat = store.start(1, roster)
  store.lore.add(
    1,
    [
      { keys: ['older'], content: 'deep-hit', scanDepth: 8 },
      { keys: ['hidden'], content: 'hidden-hit', scanDepth: 8 },
    ],
    chat,
  )
  chat = store.play.append(chat, { kind: 'player', text: 'older' }).cursor
  chat = store.play.append(chat, { kind: 'comment', text: 'hidden' }).cursor
  for (let i = 0; i < 5; i++) chat = store.play.append(chat, { kind: 'player', text: 'another' }).cursor
  const view = new ChatSession(store, chat, 4, 'visible').preview(model, { type: 'ask', text: 'hi' })
  assert.match(JSON.stringify(view.messages), /deep-hit/)
  assert.doesNotMatch(JSON.stringify(view.messages), /older|hidden-hit/)
})

test('Lore caches stay consistent across chats, writes, rollbacks, and separate connections', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'nobot-lore-'))
  const file = join(dir, 'test.sqlite')
  const store = new ChatStore(new DatabaseSync(file))
  const second = new ChatStore(new DatabaseSync(file))
  t.after(() => {
    second.close()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const chat = store.start(1, { actors: [], muted: [] })
  const other = store.start(1, { actors: [], muted: [] })
  const snapshot = () => store.lore.forPrompt(1, chat)
  store.lore.add(1, [{ constant: true, content: 'first' }], chat)
  const first = snapshot()
  assert.equal(snapshot(), first)
  assert.throws(() => first[0]!.keys.push('invalid'))
  assert.equal(store.lore.forPrompt(1, other).length, 0)
  const entry = snapshot()[0]!
  assert.throws(
    () =>
      store.transaction(() => {
        store.lore.change(1, entry.id, entry.updatedAt, entrySchema.parse({ content: 'rollback' }))
        assert.equal(snapshot()[0]?.content, 'rollback')
        throw new Error('Transaction aborted.')
      }),
    /abort/,
  )
  assert.equal(snapshot()[0]?.content, 'first')
  second.lore.change(1, entry.id, entry.updatedAt, entrySchema.parse({ content: 'second' }))
  assert.equal(snapshot()[0]?.content, 'second')
  store.lore.change(1, entry.id, snapshot()[0]!.updatedAt)
  assert.equal(snapshot().length, 0)
})

test('Lore renders in eight positions, formats each section once, and uses outlets only on request', (t) => {
  const { store, roster } = setup(t)
  const { preset } = importPreset({
    prompts: [{ identifier: 'main', content: 'Here {{outlet::A}}.' }],
    wi_format: '<wi>{0}</wi>',
  })
  const chat = store.start(1, roster, {
    promptPreset: store.prompts.create(preset).id,
    authorNote: { text: 'NOTE', scan: true, role: 'system', depth: 0, order: 100, interval: 1 },
  })
  const entries = readBook({
    entries: [
      ...Array.from({ length: 8 }, (_, position) => ({
        constant: true,
        position,
        content: `item-${position}`,
        order: 100,
        depth: 1,
        role: position === 4 ? 2 : 0,
        outletName: 'A',
      })),
      { constant: true, position: 0, order: 100, content: 'duplicate' },
      { constant: true, position: 7, content: 'no-reference', outletName: 'B' },
      { key: ['NOTE'], position: 1, content: 'author-hit', order: 200 },
    ],
  })
  store.lore.add(1, entries, chat)
  const session = new ChatSession(store, chat)
  const view = session.preview(model, { type: 'ask', text: 'line' })
  const text = view.messages.map((m) => m.content).join('\n')
  assert.match(text, /Here item-7\..*<wi>duplicate\nitem-0<\/wi>.*lilac.*<wi>item-1\nauthor-hit<\/wi>.*item-5.*item-6/s)
  assert.match(text, /item-4.*line.*item-2.*NOTE.*item-3/s)
  assert.equal(view.messages.find((m) => m.content === 'item-4')?.role, 'assistant')
  assert.doesNotMatch(text, /no-reference|outlet::/)
  assert.equal(text.match(/item-7/g)?.length, 1)
  assert.equal(view.placements.filter((p) => p.id === 'lore').length, 10)
  assert.equal(store.history(chat).length, 0)
})

test('Lore triggers distinguish normal replies, swipes, regeneration, continuations, drafts, and summaries', (t) => {
  const { store, roster } = setup(t)
  let chat = store.start(1, roster)
  chat = store.play.append(chat, { kind: 'player', text: 'hi' }).cursor
  const who = store.participants.list(chat).find((p) => p.controller === 'ai')!
  chat = store.play.append(chat, { kind: 'character', target: who.id, text: 'hey' }).cursor
  const session = new ChatSession(store, chat)
  const types = ['normal', 'swipe', 'regenerate', 'continue', 'impersonate', 'quiet']
  store.lore.add(
    1,
    types.map((trigger) => ({ constant: true, triggers: [trigger], content: `trigger-${trigger}` })),
    chat,
  )
  store.lore.add(1, [{ constant: true, content: 'actor-only', characterIds: roster.actors }], chat)
  const operations = [
    { type: 'ask', text: 'go' },
    { type: 'retry', id: chat.leaf! },
    { type: 'retry', id: chat.leaf!, mode: 'regenerate' },
    { type: 'continue' },
    { type: 'impersonate' },
    { type: 'summarize' },
  ] as const
  for (const [i, operation] of operations.entries()) {
    const text = session
      .preview(model, operation)
      .messages.map((m) => m.content)
      .join('\n')
    assert.deepEqual(text.match(/trigger-\w+/g), [`trigger-${types[i]}`])
    if (i >= 4) assert.doesNotMatch(text, /actor-only|lilac/)
  }
})

test('A stalled book pattern cannot silently remove a fact from the prompt', () => {
  const input = [`ok ${'a'.repeat(3000)}!`]
  const slow = '/(a+)+$/'
  assert.throws(
    () =>
      scan(
        [
          { key: [slow], content: 'indeterminate' },
          { key: ['ok'], content: 'fast' },
        ],
        input,
      ),
    { code: 'LORE_REGEX_TIMEOUT' },
  )
  // A successful OR is decisive. Only group scoring needs to evaluate every valid key.
  assert.deepEqual(ids(scan([{ keys: ['ok', slow], use_regex: true, content: 'hit' }], input)), ['1'])
  assert.deepEqual(ids(scan([{ key: [slow, 'ok'], content: 'hit' }], input)), ['1'])
  assert.deepEqual(
    ids(
      scan(
        [{ key: ['ok'], keysecondary: ['absent', slow], selective: true, selectiveLogic: 1, content: 'not all' }],
        input,
      ),
    ),
    ['1'],
  )
})

test('Slow patterns run away from the event loop and prevent incomplete group scoring', async () => {
  const candidates = readBook({
    entries: [
      { key: ['ok', '/(a+)+$/'], group: 'shared', content: 'first' },
      { key: ['ok'], group: 'shared', content: 'second' },
    ],
  }).map((entry, i) => ({ entry, key: String(i), source: 'world' as const }))
  const options = {
    settings: loreSettings.parse({ useGroupScoring: true }),
    recent: [`ok ${'a'.repeat(3000)}!`],
    maxContext: 4096,
    trigger: 'normal',
    turn: 1,
    previous: new Map<string, number>(),
    expand: (s: string) => s,
  }
  let yielded = false
  const turn = setImmediate(() => {
    yielded = true
  })
  await assert.rejects(runSteps(activationSteps(candidates, options), new AbortController().signal), {
    code: 'LORE_REGEX_TIMEOUT',
  })
  clearImmediate(turn)
  assert.equal(yielded, true)
})

test('A large set of correct regexes is independent of earlier matches and shared wall-clock budgets', async () => {
  const candidates = Array.from({ length: 300 }, (_, i) => ({
    key: String(i),
    source: 'world' as const,
    entry: entrySchema.parse({ keys: [`/([a-z]+) term-${i}\\b/gi`], content: 'Hit' }),
  }))
  const settings = loreSettings.parse({ recursive: false })
  const recent = [candidates.map((c) => `a term-${c.key}`).join(' ')]
  const result = await runSteps(
    activationSteps(candidates, {
      settings,
      recent,
      turn: 1,
      trigger: 'normal',
      previous: new Map(),
      maxContext: 500000,
      expand: (s) => s,
    }),
    new AbortController().signal,
  )
  assert.equal(result.accepted.length, 300)
  assert.deepEqual(result.excluded, [])
})

test('An unfinished book scan stops a real turn before transport and does not alter the branch', async (t) => {
  const { store, roster } = setup(t)
  const chat = store.start(1, roster, {})
  const profile = await store.catalog.endpoints.saveEndpoint(
    endpointInput.parse({
      name: 'Lore',
      baseUrl: 'https://mock.invalid',
      auth: 'none',
    }),
  )
  const route = `${profile.id}/lore`
  store.lore.add(1, [{ title: 'Storm', keys: ['/(a+)+$/'], content: 'story fact' }], chat)
  const transport = t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('Unexpected model request')
  })
  const session = new ChatSession(store, chat)
  const before = store.cursor(chat.id)
  await assert.rejects(session.ask(route, `${'a'.repeat(3000)}!`), {
    code: 'LORE_REGEX_TIMEOUT',
    detail: { label: '世界书条目', name: 'Storm' },
  })
  assert.equal(transport.mock.callCount(), 0)
  assert.deepEqual(store.cursor(chat.id), before)
  const next = await session.previewAsync(route, { type: 'ask', text: 'aaa' })
  assert.match(JSON.stringify(next.messages), /story fact/)
})

test('V3 lorebooks respect explicit literal keys and reject mixed invalid regex keys', () => {
  const literal = { keys: ['/rain/'], content: 'Weather', use_regex: false }
  const regex = { keys: ['ra.n'], content: 'Weather', use_regex: true, secondary_keys: ['sun'], selective: true }
  assert.equal(readBook({ spec: 'lorebook_v3', data: { entries: [literal] } })[0]?.useRegex, false)
  assert.deepEqual(ids(scan([literal])), [])
  assert.deepEqual(ids(scan([literal], ['/rain/'])), ['1'])
  assert.deepEqual(ids(scan([regex])), ['1'])
  assert.deepEqual(ids(scan([{ ...regex, keys: ['rain', '['] }])), [])
})

test('Long scan buffers preserve exact matches, even across trigram collisions, casing and recursion', () => {
  const misses = Array.from({ length: 70 }, (_, i) => ({
    key: [`miss-${i}`],
    content: 'ignored',
    caseSensitive: i % 2 === 0,
  }))
  const hit = (key: string, fields: object = {}) => ({ key: [key], content: 'hit', ...fields })
  const result = scan(
    [
      ...misses,
      hit('RIVER'),
      hit('RIVER', { caseSensitive: true }),
      hit('abc', { caseSensitive: true }),
      hit('acD', { caseSensitive: true }),
      hit('😀雪'),
      hit('叶'),
      hit('north wind'),
      hit('river', { keysecondary: ['rain'] }),
      hit('/RiVer/i'),
      hit('rain', { content: 'second-pass' }),
      hit('second-pass'),
      hit('mountain', { scanDepth: 1 }),
      hit('fille', { matchWholeWords: true }),
      hit('fille', { matchWholeWords: false }),
      hit('fille', { matchWholeWords: true }),
    ],
    ['mountain', `${'filler '.repeat(420)}River riverbed abc 😀雪 叶 north wind rain`],
  )
  assert.deepEqual(ids(result), ['71', '73', '75', '76', '77', '78', '79', '80', '84', '81'])
})
