import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { type TestContext, test } from 'node:test'
import { ChatStore } from '../src/chats/store.ts'
import { importCatalog } from '../src/imports/tavern/catalog.ts'
import { TavernContext } from '../src/imports/tavern/context.ts'

function fixture(t: TestContext) {
  const db = new DatabaseSync(':memory:')
  const store = new ChatStore(db)
  t.after(() => store.close())
  function load(input: Record<string, unknown>) {
    const files = new Map(
      Object.entries(input).map(
        ([path, value]) => [path, () => (Buffer.isBuffer(value) ? value : Buffer.from(JSON.stringify(value)))] as const,
      ),
    )
    const ctx = new TavernContext(db, store, files, () => {})
    store.transaction(() => importCatalog(ctx))
    return ctx
  }
  return { store, load }
}

const image = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
)
const entry = { content: 'A remembered fact', constant: true }
const book = { entries: [entry] }

test('Tavern catalog resolves source filenames, standalone books, and persona links without changing account defaults', (t) => {
  const { store } = fixture(t)
  const settings = {
    username: 'Player',
    user_avatar: 'p.png',
    power_user: {
      personas: { 'p.png': 'Player' },
      persona_descriptions: {
        'p.png': {
          description: 'A visitor',
          position: 4,
          role: 2,
          depth: 4,
          lorebook: 'Journal',
          connections: [
            { type: 'character', id: 'NPC.png' },
            { type: 'group', id: '42' },
          ],
        },
      },
    },
    tag_map: { 'NPC.png': ['tag-1'] },
    tags: [{ id: 'tag-1', name: 'Local' }],
    world_info_settings: { world_info_depth: 6, world_info: { globalSelect: ['Atlas'] } },
    oai_settings: { preset_settings_openai: 'Narrator' },
  }
  const input = {
    'settings.json': settings,
    'User Avatars/p.png': image,
    'characters/NPC.png': store.images.exportPng(
      store.characters.create({
        name: 'Guide',
        characterBook: { name: 'Snapshot', ...book },
        extensions: { world: 'Atlas' },
      }),
    ),
    'worlds/Atlas.json': { entries: { 0: { ...entry, key: ['bridge'] } } },
    'worlds/Journal.json': book,
    'OpenAI Settings/Narrator.json': {
      main_prompt: 'Continue',
      temperature: 0.7,
      reverse_proxy: 'credential-omitted',
      extensions: {
        tavern_helper: {
          scripts: [
            { type: 'script', enabled: true, name: 'Helper', content: 'throw Error("never run during import")' },
          ],
        },
      },
    },
  }
  // Build the PNG in an independent source catalog to avoid introducing a target conflict.
  const target = fixture(t)
  const before = target.store.prompts.worldPreset(1)
  const result = target.load(input)
  assert.deepEqual(
    result.items.map((x) => x.status),
    Array(5).fill('ready'),
  )
  const actor = result.characters.get('NPC.png')!.id
  const player = result.personas.get('p.png')!.id
  assert.deepEqual(target.store.characters.get(actor).tags, ['Local'])
  assert.equal(target.store.personas.get(1, actor).player, player)
  assert.deepEqual(result.groupPersonas.get('42'), ['p.png'])
  assert.equal(result.defaultPersona, 'p.png')
  assert.deepEqual(result.globalBooks, ['Atlas'])
  const persona = target.store.characters.get(player)
  assert.ok(persona.avatar)
  assert.deepEqual(persona.personaInjection, { position: 'depth', role: 'assistant', depth: 4 })
  const books = target.store.books.list(1)
  assert.deepEqual(books.find((x) => x.name === 'Atlas')?.actors, [actor])
  assert.deepEqual(books.find((x) => x.name === 'Journal')?.personas, [player])
  assert.deepEqual(books.find((x) => x.name === 'Snapshot')?.actors, [])
  const preset = target.store.prompts.get(result.presets.get(result.defaultPreset!)!)
  assert.equal(preset.scripts, 1)
  assert.equal(preset.preset.scanDepth, 6)
  assert.equal(target.store.prompts.worldPreset(1), before)
  assert.doesNotMatch(JSON.stringify(preset), /credential-omitted/)
  assert.equal(
    target.load(input).items.every((item) => item.status === 'duplicate'),
    true,
  )
  assert.equal(target.store.personas.get(1, actor).revision, 1)
})

test('Tavern imports append disabled regexes once and retain quick replies as manual templates', (t) => {
  const { store, load } = fixture(t)
  const rule = { scriptName: 'Label', findRegex: '/red/g', replaceString: 'blue', placement: [2], markdownOnly: true }
  const input = {
    'settings.json': { extension_settings: { regex: [rule, { ...rule, placement: [99] }] } },
    'QuickReplies/Modern.json': { qrList: [{ label: 'A', message: 'Hi', executeOnStartup: true }] },
    'QuickReplies/Legacy.json': {
      quickReplySlots: [
        { label: 'B', mes: 'Bye' },
        { label: 'B', mes: 'duplicate' },
      ],
    },
  }
  const first = load(input)
  assert.equal(first.items.filter((x) => x.status === 'invalid').length, 1)
  const { rules } = store.regex.global()
  assert.equal(rules.length, 1)
  assert.equal(rules[0]!.enabled, false)
  assert.equal(rules[0]!.source.ai_output, true)
  const replies = store.quickReplies.list().map((item) => store.quickReplies.get(item.id).replies)
  assert.deepEqual(replies, [[{ label: 'B', text: 'Bye' }], [{ label: 'A', text: 'Hi' }]])
  const repeated = load(input)
  assert.equal(repeated.items.filter((x) => x.status === 'duplicate').length, 3)
  assert.equal(store.regex.global().revision, 1)
})

test('World Info filters bind by avatar keys and tag IDs, never by an unrelated display name', (t) => {
  const { store, load } = fixture(t)
  const filter = [
    { type: 'character', name: 'NPC' },
    { type: 'persona', name: 'hero.png' },
    { type: 'tag', name: 'tag-1' },
  ]
  const result = load({
    'settings.json': { power_user: { personas: { 'hero.png': 'Player' } }, tags: [{ id: 'tag-1', name: 'Party' }] },
    'characters/NPC.json': { name: 'Guide' },
    'worlds/Restricted.json': {
      entries: [
        { ...entry, characterFilter: filter },
        { ...entry, characterFilter: [{ type: 'character', name: 'Guide', state: 'excluded' }] },
      ],
    },
  })
  const id = result.books.get('Restricted')!
  const entries = store.books.page(1, id, '', 0, 5).entries
  assert.equal(entries.length, 1)
  assert.deepEqual(
    store.books.entry(1, id, entries[0]!.id).entry.visibility?.map((r) => r.name),
    [result.characters.get('NPC.json')!.id, result.personas.get('hero.png')!.id, 'Party'],
  )
  assert.ok(result.items.find((x) => x.kind === 'books')?.warnings.length)
})
