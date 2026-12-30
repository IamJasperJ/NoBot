import assert from 'node:assert/strict'
import { cp } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { fixture } from '../../web/test/fixture.mjs'
import { configure, reference } from './reference.mjs'

// This opt-in suite needs the separately distributed Bridge. Never load other installed plugins.
const examples = [
  '/let x old | /let show {: /pass {{var::x}} :} | /if left=true {: /let x new | /:show :}',
  '/let visit {: /pass {{timesIndex}} :} | /times 2 {: /:visit :}',
  '/pass hello | /run {: /pass {{pipe}}! :}',
  '/if left=0.0 else={: /pass zero :} {: /pass number :}',
  '/run name=Blue {: name=Pink /pass {{var::name}} :}',
  '/if left=Warm right=warm else={: /pass cool :} {: /pass hot :}',
  '/if left=off rule=not {: /pass yes :}',
  '/if left=0 else="/pass B" "/pass A"',
  '/let mood rain | /if left=mood right=RAIN rule=eq {: /pass {{var::mood}} :}',
  '/let count 4 | /if left=count rule=gt right=2 {: /pass large :}',
  '/setvar key=score 0 | /while left=score rule=lt right=3 {: /incvar score :} | /getvar score',
  '/times 3 {: /pass {{timesIndex}} :}',
  '/pass outer | /times 2 {: /pass {{pipe}}-{{timesIndex}} :}',
  '/pass outer | /if left=true {: /pass {{pipe}} :}',
  '/pass outer | /if left=false {: /pass fail :} | /pass {{pipe}}-ok',
  '/times 4 {: /if left={{timesIndex}} rule=eq right=2 {: /break stopped :} | /pass next :}',
  '/times 3 {: /times 2 {: /pass {{timesIndex}} :} | /pass {{pipe}}:{{timesIndex}} :}',
  '/let x old | /if left=true {: /var key=x new :} | /pass {{var::x}}',
  '/let x old | /if left=true {: /let x new :} | /pass {{var::x}}',
  '/let action {: /pass Hi :} | /run action',
  '/let greet {: name=World /pass Hi {{var::name}} :} | /run name=Guide greet',
  '/let action {: /pass value | /break done | /pass nope :} | /:action',
  '/let x 1 | /times 3 {: /add x 1 | /var key=x :} | /var x',
  '/times 0 {: /pass hi :}',
  '/if left=12 rule=in right=2 {: /pass yes :}',
  '/pass done | /times 2 {: /pass {{pipe}} | /break :}',
  '/pass initial | /times 2 {: /let x hi | /pass {{var::x}} :}',
  '/if left=no {: /pass yes :}',
  '/if left=1 rule=eq right=1 /pass Hi',
  '/let greet {: name=World /pass Hi {{var::name}} :} | /:greet name=Guide',
  '/let greet {: name=World /pass Hi {{var::name}} :} | /run greet',
  '/if left=0 else={: /pass a | /pass {{pipe}}b :} {: /pass x :}',
  '/if left=1 {: /pass "a|b" :}',
  '/let key=score 1 | /while left=score rule=lt right=3 {: /add score 1 | /var key=score :} | /var score',
  '/let x 0 | /while left=x rule=lt right=3 {: /add x 1 | /var key=x :} | /var x',
  '/times 2 {: /pass {{timesIndex}} | /break :}',
  '/let greet {: /pass {{pipe}} :} | /pass my | /:greet',
  '/times 2 {: /let hi {: /pass {{timesIndex}} :} | /:hi :}',
  '/times 2 {: /pass | /pass {{pipe}} :}',
  '/setvar key=num 0 | /times 3 {: /incvar num :}',
  '/let x 1 | /add x 2 3',
  '/add 1.5 2',
  '/sub 7 4',
  '/mod 9 4',
  '/pass foo | /if left=1 {: /pass :}',
  '/pass foo | /times 2 {: /pass {{pipe}}-{{timesIndex}} :}',
  '/let x good | /if left=1 {: /let x bad | /pass {{var::x}} :} | /pass {{pipe}}-{{var::x}}',
  '/pass 7 | /setvar key=number | /getvar number',
  '/let first AB | /let f {: /pass {{var::first}} :} | /var first CD | /:f',
  '/let action {: /pass welcome :} | /run action | /pass {{pipe}}!',
  '/times 2 {: /if left={{timesIndex}} right=0 {: /break stop :} | /pass continue :}',
  '/pass 42 | /if left=1 {: /let v {{pipe}} | /pass {{var::v}} :}',
  '/times 2 {: /pass hi :} | /if left={{pipe}} right=HI {: /pass yes :}',
  '/times 2 {: /if left={{timesIndex}} right=1 else={: /pass fail :} {: /pass ok :} :}',
  '/setvar key=gate Off | /if left=gate rule=not else={: /pass no :} {: /pass yes :}',
  '/setvar key=visits 0 | /times 4 {: /incvar visits | /if left=visits right=2 {: /break found :} :} | /pass {{pipe}}-{{getvar::visits}}',
  '/times 2 {: /pass {{timesIndex}} | /if left={{pipe}} right=1 {: /pass End :} :}',
  '/if left=foo right=BAR rule=nin {: /pass ok :}',
  '/if left=0.5 right=1 rule=lte {: /pass yes :}',
  '/let value 5 | /mul value 3',
  '/min 1 -3 5',
  '/max -1 -2 0',
  '/setvar key=out start | /times 3 {: /addvar key=out -{{timesIndex}} :} | /getvar out',
  '/let key=shout {: word=test /pass {{var::word}}! :} | /call word=Rain shout',
  '/let outer old | /if left=1 {: /let inner new | /var key=outer {{var::inner}} :} | /var outer',
  '/if left=yes rule=neq right=NO {: /pass yes :}',
]

test('Command pipelines agree with the reference on control flow, pipe values and scoped changes', {
  timeout: 150000,
}, async (t) => {
  const plugin = resolve(process.env.NOBOT_BRIDGE_DIR ?? 'plugins/tavern-bridge')
  const host = await fixture(t, undefined, (dir) => cp(plugin, join(dir, 'tavern-bridge'), { recursive: true }))
  const page = await reference(t, host)
  await configure(page, host.modelURL, {
    spec: 'chara_card_v2',
    spec_version: '2.0',
    data: {
      name: 'Guide',
      description: 'Test',
      first_mes: 'Welcome',
      creator: '',
      creator_notes: '',
      tags: [],
      personality: '',
      scenario: '',
      mes_example: '',
      alternate_greetings: [],
      character_version: '',
      system_prompt: '',
      post_history_instructions: '',
      extensions: {},
    },
  })
  const { post } = host
  await post('/plugins/tavern-bridge', { enabled: true, revision: 0, values: {} }, 'PUT')
  const actor = await post('/characters', { name: 'Guide', greeting: 'Welcome' })
  let cursor = await post('/worlds/1/chats', {
    roster: { actors: [actor.id], muted: [] },
    options: { model: 'compatible/test' },
  })
  for (const source of examples) {
    await t.test(source, async () => {
      const expected = await page.evaluate(async (text) => {
        const ctx = window.SillyTavern.getContext()
        const result = await ctx.executeSlashCommandsWithOptions(text, {
          handleParserErrors: false,
          handleExecutionErrors: false,
        })
        if (result.isError || result.isAborted) throw Error('Reference rejected command')
        return { pipe: result.pipe, variables: ctx.chatMetadata.variables ?? {} }
      }, source)
      const response = await post(`/worlds/1/chats/${cursor.id}/commands`, {
        command: `/st ${source}`,
        revision: cursor.revision,
      })
      cursor = response.cursor
      assert.equal(response.result, expected.pipe)
      const { entries } = await post(`/worlds/1/chats/${cursor.id}/variables`, undefined, 'GET')
      const actual = Object.fromEntries(entries.map(({ name, value }) => [name, value]))
      assert.deepEqual(
        actual,
        Object.fromEntries(Object.entries(expected.variables).map(([key, val]) => [key, String(val)])),
      )
    })
  }
})
