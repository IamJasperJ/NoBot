import { contentText, type Message } from '@earendil-works/pi-ai'
import type { PromptInjection } from '../../shared/generation.ts'
import type { ChatParticipant } from '../chats/participant.ts'
import type { Activated } from '../lore/activation.ts'
import { dialogueExamples } from './card-fields.ts'
import type { Round } from './context.ts'
import type { Definition, PromptRole, Trigger } from './preset.ts'
import type { WorldInfo } from './world-info.ts'

export interface Block {
  id: string
  source: string
  owner?: string
  reason?: string
  role: PromptRole
  text: string
  placement: 'before' | 'after' | number
  order: number
  priority: number
  lorePriority?: number
  required: boolean
  // Ordered preset instructions reserve space, but remain editable by authorized block hooks.
  reserve?: boolean
  label?: string
  locked?: boolean
  presetText?: string
  name?: string
  example?: { marker: string; user: string; actors: string[]; grouped: boolean }
  lore?: Activated[]
  outlets?: Activated[]
}
export function planPrompts(
  preset: Round['selected']['preset'],
  operation: Trigger,
  retryMode: 'swipe' | 'regenerate' = 'swipe',
) {
  const available = new Map(preset.prompts.map((p) => [p.identifier, p]))
  const excluded: { id: string; reason: string }[] = []
  const enabled = new Map<string, Definition>()
  let main: { definition: Definition; afterHistory: boolean } | undefined
  for (const slot of preset.order) {
    const p = available.get(slot.identifier)!
    if (p.identifier === 'main') main = { definition: p, afterHistory: enabled.has('chatHistory') }
    if (!slot.enabled) excluded.push({ id: p.identifier, reason: 'disabled' })
    else if (
      p.triggers.length &&
      !p.triggers.includes(operation) &&
      !(operation === 'retry' && p.triggers.includes(retryMode)) &&
      !(operation === 'follow' && p.triggers.includes('ask'))
    )
      excluded.push({ id: p.identifier, reason: 'trigger' })
    else enabled.set(p.identifier, p)
  }

  return { enabled, excluded, main }
}

// Anchor relative injections to the main prompt, including its absolute depth and order.
function injectionBlocks(items: readonly PromptInjection[], plan: ReturnType<typeof planPrompts>) {
  const main = plan.main?.definition
  const groups: { before: Block[]; after: Block[]; in_chat: Block[] } = { before: [], after: [], in_chat: [] }
  for (const { id, position, role, depth, content } of items) {
    if (position === 'none' || !content.trim()) continue
    const relative = position !== 'in_chat'
    if (relative && !main) {
      plan.excluded.push({ id, reason: 'disabled' })
      continue
    }
    const absolute = relative && main?.depth != null
    groups[position].push({
      id,
      source: id,
      text: content,
      priority: 70,
      required: true,
      locked: true,
      placement: relative ? (main?.depth ?? (plan.main?.afterHistory ? 'after' : 'before')) : depth,
      order: absolute ? main.order : 100,
      role: absolute ? main.role : role,
    })
  }
  // Prepend relative before items and insert absolute after items immediately after main.
  if (main?.depth != null) groups.after.reverse()
  else groups.before.reverse()
  return groups
}

// At-depth personas do not depend on the ordered persona marker. Note placements share its interval and role.
export function personaExtension(info: WorldInfo, text: string): Block | undefined {
  const target = info.personaTarget
  if (!target || !text.trim()) return
  return {
    id: 'personaDescription',
    source: 'personaDescription',
    owner: info.personaPosition === 'depth' ? undefined : 'authorsNote',
    placement: target.depth,
    role: target.role,
    order: target.order,
    text,
    required: true,
    priority: 90,
    ...(info.references.size ? { outlets: [...info.references] } : {}),
  }
}

export function buildBlocks(
  round: Round,
  index: number,
  history: Message[],
  operation: Trigger,
  info: WorldInfo,
  structured: boolean,
  plan: ReturnType<typeof planPrompts>,
  injections?: readonly PromptInjection[],
) {
  const { preset } = round.selected
  const person = round.participants[index]!
  const { speakers } = person
  const { user, assistant } = speakers
  const char = assistant?.data
  const grouped = round.actors.length > 1
  const blocks: Block[] = []
  const { enabled, excluded } = plan
  const { persona, expand, presetText, format, example, unsupported, references, depth, note } = info
  excluded.push(...info.excluded)
  const join = preset.groupMode === 'join'
  // In custom worlds, Join exposes only public profiles of other characters, even with imported presets.
  const cast = round.actors.filter((actor) => preset.includeMuted || !actor.muted || actor.id === assistant?.id)
  const profiles: ChatParticipant[] = join && !round.shared && grouped ? [...cast] : []
  if (assistant && !profiles.some((p) => p.id === assistant.id)) profiles.push(assistant)
  const joined = info.cards?.joined
  const biography = (member: ChatParticipant) => {
    const value = [member.data.name, member.data.publicDescription].filter(Boolean).join(' · ')
    return joined ? joined.prepare(member, 'Description', value) : value
  }
  const addPersona = () => {
    if (!info.personaTarget || !persona) return
    references.clear()
    const block = personaExtension(info, expand(persona))
    if (block) blocks.push(block)
    references.clear()
  }
  let after = false
  // A disabled or empty main slot still anchors injections.
  const additions = injections?.length ? injectionBlocks(injections, plan) : undefined
  for (const { identifier: id } of preset.order) {
    if (id === 'main' && additions) blocks.push(...additions.before)
    const p = enabled.get(id)
    if (!p) {
      if (id === 'main' && additions) blocks.push(...additions.after)
      continue
    }
    references.clear()
    const add = (text: string, options: Partial<Block> = {}) => {
      if (!text || (!structured && !text.trim())) return
      blocks.push({
        id,
        source: id,
        owner: id,
        role: p.role,
        text: structured ? text : text.trim(),
        placement: p.depth ?? (after ? 'after' : 'before'),
        order: p.order,
        priority: 70,
        required: false,
        ...(references.size ? { outlets: [...references] } : {}),
        ...options,
        locked: p.forbidOverrides,
      })
      references.clear()
    }
    switch (id) {
      case 'main':
      case 'jailbreak': {
        const main = id === 'main'
        if (main && round.selected.builtin && !assistant) break
        const prefer = main ? preset.preferCardPrompt : preset.preferCardInstructions
        const card = main ? char?.systemPrompt : char?.postHistoryInstructions
        const override = card?.trim() && prefer && !p.forbidOverrides
        const value = override ? expand(card!, expand(p.content)) : presetText(id, p.content)
        if (value)
          add(value, {
            presetText: override ? undefined : p.content,
            source: override ? `card.${id}` : id,
            required: true,
          })
        break
      }
      case 'worldDefinition':
        if (round.world) add(`[World] ${round.world.name}\n${expand(round.world.description)}`, { required: true })
        break
      case 'worldInfoBefore':
        info.emitLore('before', p, add)
        break
      case 'worldInfoAfter':
        info.emitLore('after', p, add)
        break
      case 'personaDescription':
        if (info.personaPosition === 'prompt' && persona) add(expand(persona), { required: true })
        break
      case 'groupMembers':
        if (grouped && join)
          add(
            cast
              .filter((a) => a.data.publicDescription)
              .map(biography)
              .join('\n'),
            { required: true },
          )
        break
      case 'charDescription':
      case 'charPersonality':
      case 'scenario': {
        const field = id === 'scenario' ? 'scenario' : id === 'charDescription' ? 'description' : 'personality'
        if (joined) {
          const value = joined[field]()
          if (value) add(field === 'description' ? value : format(field, value), { required: true })
        } else if (field === 'scenario' && round.scene) {
          add(format('scenario', expand(round.scene)), { required: true })
        } else {
          for (const actor of profiles) {
            const value = actor.data[field]
            if (!value) continue
            const text = expand(value, '', actor)
            const body = field === 'description' ? text : format(field, text, actor)
            if (body)
              add(field !== 'scenario' && profiles.length > 1 ? `${actor.data.name}: ${body}` : body, {
                required: actor === assistant,
              })
          }
        }
        break
      }
      case 'location':
        if (round.location)
          add(`[Location] ${round.location.name}\n${expand(round.location.description)}`, { required: true })
        break
      case 'storyTime':
        if (round.storyTime) add(`[Story time] ${round.storyTime}`, { required: true })
        break
      case 'dialogueExamples': {
        info.emitLore('exampleBefore', p, add)
        const parts = info.cards
          ? dialogueExamples(info.cards.examples(), (text) => text)
          : profiles.flatMap((actor) => dialogueExamples(actor.data.exampleDialogue, (t) => expand(t, '', actor)))
        for (const part of parts)
          add(example(part), {
            priority: preset.pinExamples ? 100 : 25,
            example: {
              marker: info.exampleMarker(),
              user: user?.data.name ?? 'User',
              actors: cast.map((a) => a.data.name),
              grouped,
            },
          })
        info.emitLore('exampleAfter', p, add)
        break
      }
      case 'authorsNote': {
        // The persona wraps the complete note, including lore inserted on either side.
        if (info.personaPosition === 'noteBefore') addPersona()
        info.emitLore('noteBefore', p, add)
        if (note)
          add(expand(note.text), {
            placement: note.depth,
            order: note.order,
            role: note.role,
            priority: 90,
          })
        info.emitLore('noteAfter', p, add)
        if (info.personaPosition === 'noteAfter') addPersona()
        break
      }
      case 'charDepth': {
        if (depth.success && depth.data.prompt.trim())
          add(expand(depth.data.prompt), { placement: depth.data.depth, role: depth.data.role, priority: 90 })
        break
      }
      case 'summary':
        if (round.summary)
          add(`[Story so far]\n${round.summary.text}`, { priority: 90, source: String(round.summary.messageId) })
        break
      case 'chatHistory':
        if (assistant)
          add(expand(grouped ? preset.formats.newGroupChat : preset.formats.newChat), {
            id: grouped ? 'newGroupChat' : 'newChat',
            required: true,
          })
        info.emitLore('depth', p, add)
        after = true
        break
      case 'groupNudge':
        if (grouped && assistant) add(presetText(id, p.content), { required: true })
        break
      case 'continueNudge':
        if (operation === 'continue' && !preset.completion?.continuePrefill)
          add(
            presetText(id, p.content, {
              lastchatmessage: history.length ? contentText(history.at(-1)!.content).trim() : '',
            }),
            { required: true, role: 'system', placement: 'after' },
          )
        break
      case 'follow':
        if (operation === 'follow' && history.at(-1)?.role === 'assistant')
          add(presetText(id, p.content), { required: true, role: 'user' })
        break
      default:
        add(presetText(id, p.content), { presetText: p.content, reserve: p.depth === null, label: p.name })
    }
    if (id === 'main' && additions) blocks.push(...additions.after)
  }
  if (info.personaPosition === 'depth') addPersona()
  if (additions) blocks.push(...additions.in_chat)
  return { blocks, excluded, unsupported: [...unsupported] }
}
