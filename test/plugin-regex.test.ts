import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { presetRunnerId } from '../shared/plugins.ts'
import { ChatStore } from '../src/chats/store.ts'
import { registerScripts } from '../src/plugins/scripts.ts'
import { importPreset } from '../src/prompt/import.ts'
import { ChatSession } from '../src/runtime/session.ts'
import { createWorkspace } from '../src/server/workspace.ts'

const row = {
  id: 'test',
  script_name: 'Example',
  enabled: true,
  find_regex: '/blue/g',
  replace_string: 'green',
  trim_strings: ['trim'],
  run_on_edit: true,
  source: { user_input: true, ai_output: true, slash_command: false, world_info: false, reasoning: false },
  destination: { display: true, prompt: true },
  min_depth: null,
  max_depth: null,
}
test('Global rules project across chats in one account and invalidate previews and prior revisions', async (t) => {
  const service = createWorkspace(new ChatStore(new DatabaseSync(':memory:')))
  const other = new ChatStore(new DatabaseSync(':memory:'))
  t.after(() => service.close())
  t.after(() => other.close())
  const { store, panels, plugins } = service
  await registerScripts(plugins)
  const actor = store.characters.create({
    name: 'Guide',
    extensions: {
      regex_scripts: [
        {
          id: 'card',
          placement: [2],
          scriptName: 'Name',
          trimStrings: ['trim'],
          findRegex: 'x',
          replaceString: 'y',
          runOnEdit: true,
        },
      ],
    },
  })
  const preset = store.prompts.create(store.prompts.get('tavern').preset, {
    scripts: [{ name: 'x', content: 'void 0' }],
  })
  const second = store.start(1, { actors: [], muted: [] })
  const chat = store.start(1, { actors: [actor.id], muted: [] }, { promptPreset: preset.id })
  await plugins.update(presetRunnerId, { revision: 0, enabled: true, values: {} })
  assert.throws(() => panels.open(chat, presetRunnerId, 1, ['globalRegex.write'], preset.id), {
    code: 'PLUGIN_ACCESS_DENIED',
  })
  await plugins.update(presetRunnerId, {
    revision: 1,
    enabled: true,
    values: { characterRegex: true, globalRegex: true },
  })
  const { token } = panels.open(
    chat,
    presetRunnerId,
    2,
    ['globalRegex.write', 'globalRegex.read', 'characterRegex.write', 'characterRegex.read'],
    preset.id,
  )
  const write = (rules: unknown[]) =>
    panels.execute(chat, presetRunnerId, {
      token,
      revision: chat.revision,
      op: 'globalRegex.write',
      args: { revision: 0, rules },
    })
  const before = store.prompts.snapshot(1, chat, [])
  const version = store.regex.display(second).revision
  assert.throws(() => write([row, row]), { code: 'REGEX_INVALID' })
  assert.throws(() => write([{ ...row, find_regex: '[' }]), { code: 'REGEX_INVALID' })
  assert.equal(write([row]).result, 1)
  assert.throws(before, { code: 'PROMPT_CONTEXT_CONFLICT' })
  assert.throws(() => write([]), { code: 'REGEX_CONFLICT' })
  assert.notEqual(store.regex.display(second).revision, version)
  assert.equal(store.regex.context(second)[0]?.replacement, 'green')
  assert.deepEqual(other.regex.global().rules, [])
  const { cards } = store.regex.cardSelection(chat)
  const card = cards[0]!
  assert.deepEqual(card.rules[0]!.trimStrings, ['trim'])
  assert.equal(card.rules[0]!.id, 'card')
  const select = () =>
    panels.execute(chat, presetRunnerId, {
      token,
      revision: chat.revision,
      op: 'characterRegex.write',
      args: { revision: 0, id: actor.id, fingerprint: card.fingerprint, enabled: [0] },
    })
  select()
  assert.throws(select, { code: 'REGEX_CONFLICT' })
  assert.deepEqual(
    store.regex.context(chat).map((r) => r.replacement),
    ['y', 'green'], // Source-stage card rule, then the global destination rule.
  )
  store.regex.setPaused(chat, 1, true)
  assert.equal(store.regex.context(chat).length, 0)
  assert.equal(store.regex.context(second).length, 1)
})

test('Source and destination phases share preset-before-card ordering while local rules stay chat scoped', async (t) => {
  const store = new ChatStore(new DatabaseSync(':memory:'))
  t.after(() => store.close())
  const transform = (from: string, to: string, destination = false) => ({
    placement: [2],
    scriptName: from,
    findRegex: from,
    replaceString: to,
    markdownOnly: destination,
    promptOnly: destination,
  })
  const actor = store.characters.create({
    name: 'Reader',
    greeting: 'start',
    extensions: { regex_scripts: [transform('presetSource', 'blue'), transform('presetOutput', 'gold', true)] },
  })
  const { preset } = importPreset({
    main_prompt: 'Story',
    extensions: { regex_scripts: [transform('start', 'presetSource'), transform('local', 'presetOutput', true)] },
  })
  const saved = store.prompts.create(preset)
  const chat = store.start(1, { actors: [actor.id], muted: [] }, { promptPreset: saved.id })
  store.regex.replaceGlobal({ revision: 0, rules: [row] })
  const selection = store.regex.cardSelection(chat)
  let state = store.regex.selectCard(chat, selection.revision, actor.id, selection.cards[0]!.fingerprint, [0, 1])
  for (const scope of ['display', 'context'] as const)
    state = store.regex.change(chat, state.revision, undefined, {
      name: 'Local',
      scope,
      role: 'assistant',
      pattern: 'green',
      flags: '',
      replacement: 'local',
      priority: 1,
      enabled: true,
    })
  const read = () => store.timeline.page(chat)[0]!
  const preview = async () =>
    (await new ChatSession(store, chat).previewAsync('compatible/test', { type: 'ask', text: 'Next' })).messages.find(
      (m) => m.role === 'assistant',
    )?.content
  assert.equal(read().content, 'start')
  assert.equal(read().displayContent, 'gold')
  assert.equal(await preview(), 'gold')
  store.regex.selectPreset(chat, state.revision, saved.id, state.preset!.fingerprint, [])
  assert.equal(read().displayContent, undefined)
  assert.equal(await preview(), 'start')
})
