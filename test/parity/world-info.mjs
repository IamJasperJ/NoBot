import assert from 'node:assert/strict'
import { test } from 'node:test'
import { activateLore, insertionOrder } from '../../src/lore/activation.ts'
import { importLoreSettings } from '../../src/lore/settings.ts'
import { readBook } from '../../src/lore/store.ts'
import { completionCounter } from '../../src/prompt/encoding.ts'
import { TokenMeter } from '../../src/prompt/token-counter.ts'
import { fixture } from '../../web/test/fixture.mjs'
import { configure, guideCard, reference } from './reference.mjs'

test('World info activation, order, budget and timed effects match the reference scanner', {
  timeout: 150000,
}, async (t) => {
  const host = await fixture(t)
  const page = await reference(t, host)
  await configure(page, host.modelURL, guideCard())
  const chain = [
    { key: ['rain'], content: 'cloud', order: 300 },
    { key: ['cloud'], content: 'storm', order: 200 },
    { key: ['storm'], content: 'sun', order: 100 },
    { key: ['sun'], content: 'rain', order: 50, excludeRecursion: true },
  ]
  const fixed = [
    { constant: true, content: 'one', order: 100 },
    { constant: true, content: 'two', order: 80 },
    { constant: true, content: 'three', order: 60, ignoreBudget: true },
  ]
  const cases = [
    { entries: chain },
    { entries: chain, settings: { world_info_max_recursion_steps: 2 } },
    { entries: chain, settings: { world_info_min_activations: 2 }, steps: [['rain', 'ice']] },
    { entries: [{ ...chain[0], preventRecursion: true }, ...chain.slice(1)] },
    {
      entries: [
        { key: ['rain'], content: 'day', group: 'weather', groupOverride: true, order: 100 },
        { key: ['rain'], content: 'night', group: 'weather', groupOverride: true, order: 10 },
      ],
    },
    {
      entries: [
        { key: ['rain'], content: 'hold', sticky: 3, cooldown: 2 },
        { constant: true, content: 'later', delay: 3 },
      ],
      steps: Array.from({ length: 7 }, (_, i) => [...Array(i).fill('dry'), i === 1 ? 'dry' : 'rain']),
    },
    ...[8, 9, 10, 11].map((world_info_budget_cap) => ({ entries: fixed, settings: { world_info_budget_cap } })),
    ...[16, 17, 18, 19].map((world_info_budget_cap) => ({ entries: chain, settings: { world_info_budget_cap } })),
    {
      entries: [
        { constant: true, content: 'big payload', order: 200 },
        { constant: true, content: 'skip', delayUntilRecursion: 1 },
        { constant: true, content: 'keep', delayUntilRecursion: 2, ignoreBudget: true },
      ],
      settings: { world_info_budget_cap: 1 },
    },
  ]
  const meter = new TokenMeter(completionCounter('gpt-4'), true)
  for (const [i, { entries, settings, steps = [['rain']] }] of cases.entries()) {
    const config = {
      world_info_depth: 1,
      world_info_recursive: true,
      world_info_budget: 25,
      world_info_budget_cap: 0,
      world_info_max_recursion_steps: 0,
      world_info_min_activations: 0,
      world_info_min_activations_depth_max: 0,
      world_info_overflow_alert: false,
      ...settings,
    }
    const expected = await page.evaluate(
      async ({ entries, steps, config, i }) => {
        const s = await import('/script.js')
        const { oai_settings } = await import('/scripts/openai.js')
        Object.assign(oai_settings, { chat_completion_source: 'openai', openai_model: 'gpt-4' })
        const wi = await import('/scripts/world-info.js')
        const name = `Parity${i}`
        const data = {
          entries: Object.fromEntries(
            entries.map((entry, uid) => [uid, { ...structuredClone(wi.newWorldInfoEntryTemplate), uid, ...entry }]),
          ),
        }
        await wi.saveWorldInfo(name, data, true)
        wi.updateWorldInfoSettings(config, [name])
        delete s.chat_metadata.timedWorldInfo
        const turns = []
        for (const step of steps) {
          const result = await wi.checkWorldInfo(step.slice().reverse(), 4096, false)
          turns.push({ ids: [...result.allActivatedEntries].map((entry) => entry.uid), before: result.worldInfoBefore })
        }
        return turns
      },
      { entries, steps, config, i },
    )
    const candidates = readBook({ entries }).map((entry, uid) => ({ entry, key: String(uid), source: 'world' }))
    assert.equal(candidates.length, entries.length)
    const previous = new Map()
    const actual = steps.map((recent) => {
      const result = activateLore(candidates, {
        meter,
        settings: importLoreSettings(config),
        recent,
        turn: recent.length,
        previous,
        maxContext: 4096,
        trigger: 'normal',
        expand: (value) => value,
      })
      for (const line of result.accepted) if (line.timed) previous.set(line.key, recent.length)
      return {
        ids: result.accepted.map((line) => Number(line.key)),
        before: insertionOrder(result.accepted)
          .map((line) => line.text)
          .join('\n'),
      }
    })
    assert.deepEqual(actual, expected, `World info scenario ${i}`)
  }
})
