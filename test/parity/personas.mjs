import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fixture } from '../../web/test/fixture.mjs'
import { configure, guideCard, reference } from './reference.mjs'

test('persona positions, role, depth and note interval match the reference request', { timeout: 150000 }, async (t) => {
  const requests = []
  const host = await fixture(t, async (req, res) => {
    if (req.method === 'GET')
      return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: [{ id: 'test' }] }))
    let raw = ''
    for await (const chunk of req) raw += chunk
    requests.push(JSON.parse(raw).messages)
    const event = {
      id: 'persona',
      object: 'chat.completion.chunk',
      model: 'test',
      choices: [{ index: 0, delta: { role: 'assistant', content: 'Answer' }, finish_reason: 'stop' }],
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`)
  })
  const page = await reference(t, host)
  const card = guideCard()
  const preset = await configure(page, host.modelURL, card)
  const { post } = host
  const { id } = await post('/prompt-presets/import', { source: preset })
  const { name, description, first_mes: greeting } = card.data
  const actor = await post('/characters', { name, description, greeting })
  const cases = [
    ['prompt', 'system', 1],
    ['none', 'system', 1],
    ['noteBefore', 'system', 1],
    ['noteAfter', 'system', 1],
    ['noteBefore', 'system', 2],
    ['depth', 'user', 1],
    ['depth', 'assistant', 1],
    ['depth', 'system', 1],
  ]
  for (const [position, role, interval] of cases) {
    const persona = 'Persona marker'
    const text = 'Question marker'
    const note = 'Note marker'
    const depth = 1
    await page.evaluate(
      async ({ position, role, interval, persona, text, note, depth }) => {
        const s = await import('/script.js')
        const { power_user: p } = await import('/scripts/power-user.js')
        const { persona_description_positions: positions } = await import('/scripts/personas.js')
        const map = {
          prompt: 'IN_PROMPT',
          none: 'NONE',
          noteBefore: 'TOP_AN',
          noteAfter: 'BOTTOM_AN',
          depth: 'AT_DEPTH',
        }
        s.chat.splice(1)
        Object.assign(p, {
          persona_description: persona,
          persona_description_position: positions[map[position]],
          persona_description_depth: depth,
          persona_description_role: s.extension_prompt_roles[role.toUpperCase()],
        })
        Object.assign(s.chat_metadata, {
          note_prompt: note,
          note_interval: interval,
          note_depth: 0,
          note_position: s.extension_prompt_types.IN_CHAT,
          note_role: s.extension_prompt_roles.SYSTEM,
        })
        // setFloatingPrompt reads the note body from the editor and timing from chat metadata.
        $('#extension_floating_prompt').val(note)
        $('#send_textarea').val(text)
        await s.Generate('normal')
      },
      { position, role, interval, persona, text, note, depth },
    )
    const player = await post('/characters', {
      name: 'User',
      description: persona,
      personaInjection: { position, role, depth },
    })
    const chat = await post('/worlds/1/chats', {
      roster: { actors: [actor.id], player: player.id, muted: [] },
      options: { model: 'compatible/test', promptPreset: id, authorNote: { text: note, interval, depth: 0 } },
    })
    const path = `/worlds/1/chats/${chat.id}`
    const { cursor } = await post(path, undefined, 'GET')
    const { messages } = await post(`${path}/prompt-preview`, {
      revision: cursor.revision,
      operation: { type: 'ask', text },
    })
    const label = `${position} ${role} interval=${interval}`
    assert.equal(requests.length, 1, label)
    const fields = (rows) => rows.map(({ role, content }) => ({ role, content }))
    const expected = fields(requests.shift())
    assert.equal(JSON.stringify(expected).includes(persona), position !== 'none' && interval === 1, label)
    assert.deepEqual(fields(messages), expected, label)
  }
})
