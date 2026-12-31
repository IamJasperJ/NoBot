import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fixture } from '../../web/test/fixture.mjs'
import { reference } from './reference.mjs'

test('Linked personas preserve independent character and group selections', { timeout: 90000 }, async (t) => {
  const host = await fixture(t)
  const page = await reference(t, host)
  const { post } = host
  const create = (name) => post('/characters', { name })
  const actor = await create('Guide')
  const guest = await create('Guest')
  const one = await create('Reader')
  const two = await create('Traveler')
  const three = await create('Painter')
  const group = await post('/worlds/1/groups', {
    name: 'Town',
    actors: [actor.id, guest.id],
    player: two.id,
    candidates: [three.id],
  })
  const path = `/worlds/1/cast/${actor.id}/persona`
  await post(path, { revision: 0, player: one.id, candidates: [two.id] }, 'PUT')
  const expected = await page.evaluate(
    async ({ actor, group, one, two, three }) => {
      const { power_user } = await import('/scripts/power-user.js')
      const { getConnectedPersonas } = await import('/scripts/personas.js')
      const character = { type: 'character', id: actor }
      const team = { type: 'group', id: group }
      Object.assign(power_user.persona_descriptions, {
        [one]: { connections: [character] },
        [two]: { connections: [character, team] },
        [three]: { connections: [team] },
      })
      return [getConnectedPersonas(actor), getConnectedPersonas(group)]
    },
    { actor: actor.id, group: group.id, one: one.id, two: two.id, three: three.id },
  )
  const links = ({ player, candidates }) => [player, ...candidates]
  const get = (url) => post(url, undefined, 'GET')
  const team = `/worlds/1/groups/${group.id}`
  assert.deepEqual([links(await get(path)), links(await get(team))], expected)
  const choice = await post(`${team}/chats`, { player: three.id, revision: group.revision })
  const chat = await get(`/worlds/1/chats/${choice.id}`)
  assert.equal(chat.members.find((p) => p.controller === 'human').characterId, three.id)
  assert.deepEqual(links(await get(team)), expected[1])
})
