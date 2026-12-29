import type { SystemMessage } from '@earendil-works/pi-ai'
import type { ChatParticipant } from '../chats/participant.ts'
import type { Block } from './blocks.ts'
import type { Round } from './context.ts'
import { macros } from './templates.ts'
import type { WorldInfo } from './world-info.ts'

// Drafts use separate instructions. Player impersonation uses the player persona and public scene data.
export function draftPrompt(
  round: Round,
  kind: 'impersonate' | 'summarize',
  info: WorldInfo,
  player?: ChatParticipant,
  hint?: string,
) {
  const summary = kind === 'summarize'
  const { formats } = round.selected.preset
  const { expand, unsupported } = macros(
    round,
    { user: player, assistant: round.actors[0] },
    info.outletLookup,
    info.macroOptions,
  )
  const system: SystemMessage = { role: 'system', content: '', timestamp: 0 }
  const blocks: Block[] = []
  function add(id: string, text: string, required = false) {
    if (text)
      blocks.push({ id, source: id, text, role: 'system', placement: 'before', order: 0, priority: 70, required })
  }
  // Drafts have no AI speaker, so only entries without speaker restrictions are available.
  for (const position of [
    'before',
    'noteBefore',
    'exampleBefore',
    'depth',
    'exampleAfter',
    'noteAfter',
    'after',
  ] as const) {
    info.emitLore(position, { role: 'system', order: 100 }, (text, options) => {
      if (text.trim())
        blocks.push({
          id: 'lore',
          source: 'lore',
          role: 'system',
          placement: 'before',
          order: 100,
          text,
          priority: 80,
          required: false,
          ...options,
        })
    })
  }
  if (round.summary) add('summary', `[Story so far]\n${round.summary.text}`)
  if (!summary) {
    const p = player?.data
    if (p)
      add('personaDescription', [p.name, p.description, p.personality, p.scenario].filter(Boolean).join('\n'), true)
    if (round.world) add('worldDefinition', `[World] ${round.world.name}\n${round.world.description}`)
    if (round.location) add('location', `[Place] ${round.location.name}\n${round.location.description}`)
    if (round.scene) add('scenario', `[Scene] ${round.scene}`)
    if (round.storyTime) add('storyTime', `[Story time] ${round.storyTime}`)
    add(
      'groupMembers',
      round.actors
        .map((actor) => [actor.data.name, actor.data.publicDescription].filter(Boolean).join(' · '))
        .join('\n'),
    )
  }
  // A draft has no private actor context. Only explicit draft triggers may contribute custom instructions.
  const definitions = new Map(round.selected.preset.prompts.map((p) => [p.identifier, p]))
  let after = false
  for (const slot of round.selected.preset.order) {
    if (slot.identifier === 'chatHistory') after = true
    const p = definitions.get(slot.identifier)!
    if (!slot.enabled || !(p.triggers.includes(kind) || (summary && p.triggers.includes('quiet')))) continue
    info.references.clear()
    const content = expand(p.content)
    if (content.trim())
      blocks.push({
        id: p.identifier,
        source: p.identifier,
        reserve: p.depth === null,
        label: p.name,
        role: p.role,
        text: content,
        placement: p.depth ?? (after ? 'after' : 'before'),
        order: p.order,
        priority: 70,
        required: false,
        outlets: [...info.references],
      })
  }
  info.references.clear()
  const text = summary ? expand(formats.summary) : [expand(formats.impersonation), hint].filter(Boolean).join('\n')
  if (text.trim())
    blocks.push({
      id: kind,
      source: kind,
      outlets: [...info.references],
      text,
      role: 'user',
      placement: 'after',
      order: 100,
      priority: 100,
      required: true,
    })
  return { system, blocks, unsupported: [...new Set([...unsupported, ...info.unsupported])], excluded: info.excluded }
}
