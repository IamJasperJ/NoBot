import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fixture } from '../../web/test/fixture.mjs'
import { configure, guideCard, reference } from './reference.mjs'

test('History, absolute injections and example dialogues compete for the reference context budget', {
  timeout: 150000,
}, async (t) => {
  const requests = []
  const host = await fixture(t, async (req, res) => {
    if (req.method === 'GET')
      return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: [{ id: 'test' }] }))
    let body = ''
    for await (const part of req) body += part
    const { messages, max_tokens } = JSON.parse(body)
    requests.push({ messages, max_tokens })
    const event = {
      id: 'budget',
      object: 'chat.completion.chunk',
      model: 'test',
      choices: [{ index: 0, delta: { role: 'assistant', content: 'Answer' }, finish_reason: 'stop' }],
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`)
  })
  const page = await reference(t, host)
  const card = guideCard()
  card.data.mes_example = `<START>\nUser: EX1${' bird'.repeat(850)}\nGuide: reply\n<START>\nUser: EX2\nGuide: reply`
  await configure(page, host.modelURL, card)
  const actor = await host.post('/characters/import', card)
  const rule = `DEPTH_RULE${' rule'.repeat(110)}`
  const question = 'Question'
  for (const withDepth of [false, true]) {
    const turns = Array.from({ length: withDepth ? 20 : 0 }, (_, i) => ({
      name: i % 2 ? 'Guide' : 'User',
      is_user: i % 2 === 0,
      mes: `M${i}${' word'.repeat(49)}`,
    }))
    for (const window of [4096, 640]) {
      const label = `${withDepth ? 'depth-1' : 'examples'} ${window}`
      const { history, preset } = await page.evaluate(
        async ({ turns, rule, question, window }) => {
          const s = await import('/script.js')
          const { oai_settings: cfg } = await import('/scripts/openai.js')
          Object.assign(cfg, { openai_max_context: window, openai_max_tokens: 128, squash_system_messages: false })
          s.chat.splice(1)
          if (turns.length && !cfg.prompts.some((p) => p.identifier === 'rule')) {
            const group = cfg.prompt_order.find((p) => Number(p.character_id) === 100001)
            cfg.prompts.push({
              identifier: 'rule',
              name: 'rule',
              system_prompt: false,
              role: 'system',
              content: rule,
              injection_position: 1,
              injection_depth: 1,
            })
            group.order.splice(
              group.order.findIndex((p) => p.identifier === 'chatHistory'),
              0,
              {
                identifier: 'rule',
                enabled: true,
              },
            )
          }
          for (const turn of turns) s.chat.push({ ...turn, extra: {}, send_date: Date.now() })
          const history = s.chat.map(({ name, is_user, mes }) => JSON.stringify({ name, is_user, mes })).join('\n')
          const {
            prompts,
            prompt_order,
            openai_max_context,
            openai_max_tokens,
            new_chat_prompt,
            new_example_chat_prompt,
            names_behavior,
            squash_system_messages,
          } = cfg
          $('#send_textarea').val(question)
          await s.Generate('normal')
          return {
            history,
            preset: {
              prompts,
              prompt_order,
              openai_max_context,
              openai_max_tokens,
              new_chat_prompt,
              new_example_chat_prompt,
              names_behavior,
              squash_system_messages,
            },
          }
        },
        { turns, rule, question, window },
      )
      assert.equal(requests.length, 1, label)
      const expected = requests.shift()
      const content = expected.messages.map((m) => m.content)
      assert.equal(expected.max_tokens, 128, label)
      assert.equal(content.at(-1), question, label)
      // Check the control and both cutoff decisions independently of NoBot.
      const spacious = window === 4096
      assert.equal(
        content.some((s) => s.startsWith('EX1')),
        spacious,
        label,
      )
      assert.equal(content.includes('EX2'), spacious, label)
      assert.equal(content.includes(card.data.first_mes), !withDepth || spacious, label)
      if (withDepth) {
        assert.equal(content.at(-2), rule, label)
        const kept = turns.slice(spacious ? 0 : 14).map((turn) => turn.mes)
        assert.deepEqual(
          content.filter((s) => /^M\d+ /.test(s)),
          kept,
          label,
        )
      }

      const { id } = await host.post('/prompt-presets/import', { source: { ...preset, name: label } })
      const chat = await host.post('/worlds/1/chats', {
        history,
        roster: { actors: [actor.id], muted: [] },
        options: { model: 'compatible/test', promptPreset: id },
      })
      const path = `/worlds/1/chats/${chat.id}/runs`
      let job = await host.post(path, { revision: chat.revision, operation: { type: 'ask', text: question } })
      while (job.phase === 'writing') {
        await delay(25)
        job = await host.post(`${path}/${job.id}`, undefined, 'GET')
      }
      assert.equal(job.phase, 'completed', job.error ?? label)
      assert.equal(requests.length, 1, label)
      assert.deepEqual(requests.shift(), expected, label)
    }
  }
})
