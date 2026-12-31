import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fixture } from '../../web/test/fixture.mjs'
import { configure, guideCard, reference } from './reference.mjs'

test('Prompt Manager sends matching relative, absolute and triggered blocks for each generation type', {
  timeout: 150000,
}, async (t) => {
  const requests = []
  const host = await fixture(t, async (req, res) => {
    if (req.method === 'GET')
      return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: [{ id: 'test' }] }))
    let body = ''
    for await (const part of req) body += part
    requests.push(JSON.parse(body).messages)
    const event = {
      id: 'prompt',
      object: 'chat.completion.chunk',
      model: 'test',
      choices: [{ index: 0, delta: { role: 'assistant', content: 'Answer' }, finish_reason: 'stop' }],
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`)
  })
  const page = await reference(t, host)
  const card = guideCard()
  await configure(page, host.modelURL, card)
  const preset = await page.evaluate(async () => {
    const { oai_settings: cfg } = await import('/scripts/openai.js')
    const group = cfg.prompt_order.find((p) => Number(p.character_id) === 100001)
    const add = (id, settings = {}) => {
      cfg.prompts.push({ identifier: id, name: id, system_prompt: false, role: 'system', content: id, ...settings })
      return { identifier: id, enabled: true }
    }
    const prompts = ['normal', 'swipe', 'regenerate', 'continue'].map((type) =>
      add(`only-${type}`, { injection_trigger: [type] }),
    )
    for (const depth of [0, 1, 2])
      prompts.push(add(`depth-${depth}`, { injection_position: 1, injection_depth: depth }))
    prompts.push(add('early', { injection_position: 1, injection_depth: 1, injection_order: 40, role: 'user' }))
    prompts.push(add('same-slot', { injection_position: 1, injection_depth: 1 }))
    group.order.splice(
      group.order.findIndex((p) => p.identifier === 'chatHistory'),
      0,
      ...prompts,
    )
    group.order.push(add('after-history'))
    cfg.continue_nudge_prompt = 'Resume now'
    cfg.squash_system_messages = false
    const { prompts: definitions, prompt_order, new_chat_prompt, names_behavior, continue_nudge_prompt } = cfg
    return {
      prompts: definitions,
      prompt_order,
      new_chat_prompt,
      names_behavior,
      continue_nudge_prompt,
      squash_system_messages: false,
    }
  })
  const { post } = host
  const { name, description, first_mes: greeting } = card.data
  const actor = await post('/characters', { name, description, greeting })
  for (const [type, prefill] of [
    ['normal', false],
    ['swipe', false],
    ['regenerate', false],
    ['continue', false],
    ['continue', true],
  ]) {
    const history = await page.evaluate(
      async ({ type, prefill }) => {
        const s = await import('/script.js')
        const { oai_settings: cfg } = await import('/scripts/openai.js')
        cfg.continue_prefill = prefill
        const lines = s.chat.map(({ name, is_user, mes }) => JSON.stringify({ name, is_user, mes })).join('\n')
        $('#send_textarea').val(type === 'normal' ? 'Question' : '')
        await s.Generate(type)
        return lines
      },
      { type, prefill },
    )
    const label = type + (prefill ? ' prefill' : '')
    assert.equal(requests.length, 1, label)
    const expected = requests.shift()
    assert.ok(
      expected.some((m) => m.content === `only-${type}`),
      label,
    )
    const { id } = await post('/prompt-presets/import', {
      source: { ...preset, name: label, continue_prefill: prefill },
    })
    const chat = await post('/worlds/1/chats', {
      history,
      roster: { actors: [actor.id], muted: [] },
      options: { model: 'compatible/test', promptPreset: id },
    })
    const path = `/worlds/1/chats/${chat.id}/runs`
    const operation =
      type === 'normal'
        ? { type: 'ask', text: 'Question' }
        : type === 'continue'
          ? { type }
          : { type: 'retry', mode: type, id: chat.leaf }
    let job = await post(path, { revision: chat.revision, operation })
    while (job.phase === 'writing') {
      await delay(25)
      job = await post(`${path}/${job.id}`, undefined, 'GET')
    }
    assert.equal(job.phase, 'completed', job.error ?? label)
    assert.equal(requests.length, 1, label)
    assert.deepEqual(requests.shift(), expected, label)
  }
})
