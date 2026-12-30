import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readChatFile } from '../../src/play/exchange.ts'
import { pendingPrompts } from '../../src/play/injection-exchange.ts'
import { fixture } from '../../web/test/fixture.mjs'
import { configure, reference } from './reference.mjs'

test('same roleplay turn on both hosts', { timeout: 150000 }, async (t) => {
  const requests = []
  const host = await fixture(t, async (req, res) => {
    if (req.method === 'GET')
      return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: [{ id: 'test' }] }))
    let body = ''
    for await (const chunk of req) body += chunk
    const input = JSON.parse(body)
    requests.push(input.messages)
    const event = {
      id: 'replay',
      object: 'chat.completion.chunk',
      model: 'test',
      choices: [{ index: 0, delta: { role: 'assistant', content: 'Reply marker' }, finish_reason: 'stop' }],
    }
    if (!input.stream) {
      const [choice] = event.choices
      const reply = {
        ...event,
        object: 'chat.completion',
        choices: [{ index: 0, message: choice.delta, finish_reason: 'stop' }],
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify(reply))
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`)
  })
  const page = await reference(t, host)
  const card = {
    spec: 'chara_card_v2',
    spec_version: '2.0',
    data: {
      name: 'Guide',
      description: 'Profile marker',
      creator: '',
      creator_notes: '',
      tags: [],
      personality: '',
      scenario: '',
      first_mes: 'Greeting marker',
      mes_example: '',
      alternate_greetings: [],
      character_version: '',
      system_prompt: '',
      post_history_instructions: '',
      extensions: {},
    },
  }
  const preset = await configure(page, host.modelURL, card)
  const watch = (api, events) => {
    window.timeline = []
    for (const key of [
      'GENERATION_STARTED',
      'MESSAGE_SENT',
      'CHAT_COMPLETION_PROMPT_READY',
      'STREAM_TOKEN_RECEIVED',
      'GENERATION_ENDED',
    ]) {
      api.on(events[key], (value, _options, dryRun) => {
        if (key === 'CHAT_COMPLETION_PROMPT_READY' && value.dryRun) return
        const payload =
          key === 'CHAT_COMPLETION_PROMPT_READY' ? value.dryRun : key === 'GENERATION_STARTED' ? [value, dryRun] : value
        window.timeline.push([key, payload])
      })
    }
  }
  const question = 'Question marker'
  await page.evaluate(`(${watch})(SillyTavern.getContext().eventSource,SillyTavern.getContext().eventTypes)`)
  await page.evaluate(async (question) => {
    const s = await import('/script.js')
    $('#send_textarea').val(question)
    await s.Generate('normal')
  }, question)
  const ended = () => window.timeline.some(([key]) => key === 'GENERATION_ENDED')
  await page.waitForFunction(ended)
  const expected = await page.evaluate(() => window.timeline)
  assert.equal(requests.length, 1)
  assert.deepEqual(
    expected.map(([key]) => key),
    ['GENERATION_STARTED', 'MESSAGE_SENT', 'CHAT_COMPLETION_PROMPT_READY', 'STREAM_TOKEN_RECEIVED', 'GENERATION_ENDED'],
  )
  const ref = requests[0]
  assert.deepEqual(
    ref.slice(-2).map((m) => m.content),
    [card.data.first_mes, question],
  )
  const script = {
    type: 'script',
    name: 'Observer',
    enabled: true,
    content: `(${watch})({on:eventOn},tavern_events);document.body.dataset.ready="1"`,
  }
  const { post, base } = host
  const { id } = await post('/prompt-presets/import', {
    source: { ...preset, extensions: { tavern_helper: { scripts: [script] } } },
  })
  await post('/plugins/nobot.scripts', { enabled: true, revision: 0, values: { draft: true } }, 'PUT')
  const { name, description, first_mes: greeting } = card.data
  const actor = await post('/characters', { name, description, greeting })
  const chat = await post('/worlds/1/chats', {
    roster: { actors: [actor.id], muted: [] },
    options: { model: 'compatible/test', promptPreset: id },
  })
  await host.page.goto(base)
  const frame = host.page.frameLocator('iframe[title="NoBot Scripts"]').locator('body[data-ready]')
  await frame.waitFor({ state: 'attached' })
  await host.page.locator('.draft').fill(question)
  await host.page.getByRole('button', { name: '发送', exact: true }).click()
  await host.page.getByText('Reply marker', { exact: true }).first().waitFor()
  const view = await (await frame.elementHandle()).ownerFrame()
  await view.waitForFunction(ended, null, { timeout: 6000 })
  const actual = await view.evaluate(() => window.timeline)
  assert.equal(requests.length, 2)
  assert.deepEqual(requests[1], ref)
  assert.deepEqual(actual, expected)
  const template = '{{user}} -> {{char}} / {{lastMessageId}} / {{lastMessage}}'
  const referenceState = await page.evaluate(async (template) => {
    const ctx = window.SillyTavern.getContext()
    await ctx.executeSlashCommandsWithOptions('/setvar key=coins 8')
    await ctx.executeSlashCommandsWithOptions('/inject id=scene position=after Night')
    return {
      expanded: ctx.substituteParams(template),
      history: [{ chat_metadata: ctx.chatMetadata }, ...ctx.chat].map((item) => JSON.stringify(item)).join('\n'),
    }
  }, template)
  assert.equal(await view.evaluate((template) => substitudeMacros(template), template), referenceState.expanded)
  const parsed = readChatFile(referenceState.history)
  assert.equal(String(parsed.state.variables?.coins), '8')
  assert.equal(parsed.state.injections?.scene?.value, 'Night')
  assert.deepEqual(pendingPrompts(parsed.state.injections)[0].item, {
    id: 'scene',
    content: 'Night',
    role: 'system',
    position: 'after',
    depth: 4,
    should_scan: false,
    once: false,
  })
  assert.deepEqual(
    parsed.messages.map((m) => m.text),
    [card.data.first_mes, question, 'Reply marker'],
  )
  const instruction = 'Quiet marker'
  await page.evaluate(async (quietPrompt) => {
    const s = await import('/script.js')
    await s.generateQuietPrompt({ quietPrompt })
  }, instruction)
  const path = `/worlds/1/chats/${chat.id}/injections`
  const { revision } = await post(path, undefined, 'GET')
  await post(path, { revision, active: [pendingPrompts(parsed.state.injections)[0].item], discard: [] }, 'PUT')
  await host.page.reload()
  await frame.waitFor({ state: 'attached' })
  const draft = frame.evaluate(
    (_, prompt) => NoBot.generateDraft({ mode: 'context', role: 'system', prompt }),
    instruction,
  )
  await host.page.getByRole('checkbox', { name: /本次允许模型/ }).check()
  await host.page.getByRole('button', { name: '允许本次生成' }).click()
  await draft
  assert.equal(requests.length, 4)
  assert.deepEqual(requests[3], requests[2])
})
