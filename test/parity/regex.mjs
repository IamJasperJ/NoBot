import assert from 'node:assert/strict'
import { test } from 'node:test'
import { apiFetch, fixture } from '../../web/test/fixture.mjs'
import { reference } from './reference.mjs'

test('Edited text and public reasoning use separate source and display regex phases', {
  timeout: 150000,
}, async (t) => {
  const host = await fixture(t)
  const ref = await reference(t, host)
  const scripts = [
    { findRegex: '/first/g', replaceString: 'ordered', markdownOnly: true },
    { findRegex: '/blue/g', replaceString: 'first', runOnEdit: false },
    { findRegex: '/red/g', replaceString: 'every', runOnEdit: true, minDepth: 3, maxDepth: 4 },
    { findRegex: '/gold/g', replaceString: 'screen', markdownOnly: true, runOnEdit: false, maxDepth: 0 },
    { findRegex: '/gold/g', replaceString: 'model', promptOnly: true, runOnEdit: false, minDepth: 1 },
  ].map((rule, i) => ({
    id: String(i),
    scriptName: `Rule ${i}`,
    placement: [2, 6],
    substituteRegex: 0,
    trimStrings: [],
    ...rule,
  }))
  const text = 'blue red gold'
  const expected = await ref.evaluate(
    async ({ scripts, text }) => {
      const { extension_settings } = await import('/scripts/extensions.js')
      const { getRegexedString, regex_placement } = await import('/scripts/extensions/regex/engine.js')
      extension_settings.regex = scripts
      return [false, true].map((isEdit) => {
        const render = (source, isPrompt = false) => {
          const stored = getRegexedString(text, source, { isEdit })
          return getRegexedString(stored, source, { isMarkdown: !isPrompt, isPrompt, depth: isPrompt ? 1 : 0 })
        }
        return {
          body: render(regex_placement.AI_OUTPUT),
          reasoning: render(regex_placement.REASONING),
          prompt: render(regex_placement.AI_OUTPUT, true),
        }
      })
    },
    { scripts, text },
  )

  const { post, base, page } = host
  await post('/app-settings', { model: 'compatible/test' }, 'PATCH')
  const preset = await post('/prompt-presets/import', {
    source: { name: 'Edit', main_prompt: 'Test', extensions: { regex_scripts: scripts } },
  })
  const actor = await post('/characters', { name: 'Guide' })
  const chat = await post('/worlds/1/chats', {
    roster: { actors: [actor.id], muted: [] },
    options: { promptPreset: preset.id },
    history: JSON.stringify({ name: 'Guide', is_user: false, mes: text, extra: { reasoning: text } }),
  })
  const path = `/worlds/1/chats/${chat.id}`
  await page.goto(base)
  for (const [index, value] of expected.entries()) {
    const { cursor, messages } = await (await apiFetch(`${base}/api${path}`)).json()
    const [line] = messages
    const preview = await post(`${path}/prompt-preview`, {
      revision: cursor.revision,
      operation: { type: 'ask', text: 'Next' },
    })
    assert.equal(line.content, text)
    assert.equal(line.reasoning.text, text)
    assert.equal(line.displayContent, value.body)
    assert.equal(line.reasoning.display, value.reasoning)
    assert.ok(JSON.stringify(preview).includes(value.prompt))
    if (!index) await post(`${path}/messages/${line.id}`, { revision: cursor.revision, text, reasoning: text }, 'PATCH')
  }
  await page.reload()
  const note = page.locator('#chat article .public-reasoning')
  await note.locator('summary').click()
  assert.equal(await note.locator('div').innerText(), expected[1].reasoning)
  await page.getByRole('button', { name: '编辑消息', exact: true }).click()
  await note.locator('summary').click()
  await note.locator('textarea').fill('red gold')
  await page.locator('.edit-actions [type=submit]').click()
  await note.locator('summary').click()
  await note.getByText('every screen', { exact: true }).waitFor()
})
