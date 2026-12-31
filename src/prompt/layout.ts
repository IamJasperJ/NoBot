import type { Message, SystemMessage } from '@earendil-works/pi-ai'
import { imageRefs } from '../chats/images.ts'
import { DomainError } from '../i18n/index.ts'
import {
  adaptPrompt,
  blockMessages,
  type OutgoingMessage,
  type PromptPiece,
  type PromptPolicy,
  squashSystem,
  toolHeader,
} from '../providers/prompt.ts'
import type { Block } from './blocks.ts'
import { countMessage, countText, type Limits, messageCost, prefetchMessages } from './budget.ts'
import type { PromptRole } from './preset.ts'
import type { PromptProjection } from './projection.ts'
import type { TokenMeter } from './token-counter.ts'
import { finish } from './work.ts'

interface Placement {
  id: string
  source: string
  role: PromptRole
  requested: PromptRole
  reason?: string
  placement: Block['placement']
  message: number
  tokens: number
}
type PreparedBlock = Block & { lines: OutgoingMessage[]; cost: number }

// Always reserve pending tool exchanges as a unit; only visible dialogue can be trimmed.
function* allocate(
  system: SystemMessage,
  history: Message[],
  pendingCost: number,
  blocks: PreparedBlock[],
  budget: Limits,
  meter: TokenMeter | undefined,
  structured: boolean,
  omitted: ReadonlySet<number>,
) {
  const chosen = new Set<Block>()
  let left = budget.available
  function reserve(name: string, amount: number) {
    left -= amount
    if (left < 0)
      throw new DomainError('CONTEXT_BUDGET_EXCEEDED', {
        name,
        tokens: -left,
      })
  }
  if (
    !structured ||
    system.content.length ||
    system.toolsAdded?.length ||
    system.toolsRemoved?.length ||
    system.sections
  )
    reserve('system', yield* countMessage(system, meter))
  reserve('tools', pendingCost)
  for (const b of blocks)
    if (b.required || b.reserve) {
      reserve(b.label || b.id, b.cost)
      chosen.add(b)
    }
  const optional = blocks
    .filter((b) => !chosen.has(b))
    .sort((a, b) => b.priority - a.priority || (b.lorePriority ?? 0) - (a.lorePriority ?? 0))
  function fit(b: PreparedBlock) {
    const size = b.cost
    if (size <= left) {
      chosen.add(b)
      left -= size
    }
  }
  // Reserve the current input before fitting pinned examples, lore, and other high-priority blocks.
  // Preserve entire turns on single-system protocols and individual messages on structured ones.
  let historyCost = 0
  let remainingImages = 12
  let start = history.length
  while (start > 0) {
    let from = start
    let amount = 0
    let images = 0
    do {
      const m = history[--from]!
      if (omitted.has(from)) continue
      amount += yield* countMessage(m, meter)
      images += imageRefs(m)?.length ?? 0
      if (structured || m.role === 'user') break
    } while (from > 0)
    if (start === history.length) {
      reserve('chatHistory', amount)
      for (const b of optional) if (b.priority >= 75) fit(b)
    } else if (amount > left || images > remainingImages) break
    else left -= amount
    historyCost += amount
    remainingImages -= images
    start = from
  }
  for (const b of optional) if (b.priority < 75 || !history.length) fit(b)
  return { chosen, start, historyCost }
}

const roleOrder = { assistant: 0, user: 1, system: 2 }
// Depth prompts follow the preset, then the note (including its wrappers), card, persona and lore.
// Use the owning slot so note-bound lore and persona text stay together.
function depthSource(block: Block) {
  if (block.owner === 'authorsNote') return 1
  if (block.owner === 'charDepth') return 2
  if (block.id === 'personaDescription' && !block.owner) return 3
  if (block.lore) return 4
  return 0
}

function place(blocks: PreparedBlock[], length: number, structured: boolean, continuation?: OutgoingMessage) {
  // A nudged continuation moves the final reply after injection. Prefill removes it before injection.
  const depthOrigin = length + Number(structured && !!continuation)
  const before: PreparedBlock[] = [],
    after: PreparedBlock[] = []
  const depth = new Map<number, PreparedBlock[]>()
  for (const block of blocks) {
    if (block.placement === 'before') before.push(block)
    else if (block.placement === 'after') after.push(block)
    else {
      const i = Math.min(length, Math.max(0, depthOrigin - block.placement))
      const list = depth.get(i) ?? []
      list.push(block)
      depth.set(i, list)
    }
  }
  // Depth is relative to the selected branch. At equal order the most authoritative role comes last.
  for (const list of depth.values())
    list.sort((a, b) =>
      structured
        ? Number(b.placement) - Number(a.placement) ||
          a.order - b.order ||
          roleOrder[a.role] - roleOrder[b.role] ||
          depthSource(a) - depthSource(b)
        : a.order - b.order,
    )
  return { before, after, depth }
}

// Combine only injections sharing the same depth, order and role. Keep every source for reports and variables.
function emitDepth(
  group: PreparedBlock[],
  policy: PromptPolicy,
  emit: (b: PreparedBlock, joined?: Block[], combined?: OutgoingMessage[]) => void,
) {
  for (let i = 0; i < group.length; ) {
    const block = group[i++]!
    const start = i
    if (policy.structured) {
      while (i < group.length) {
        const next = group[i]!
        if (next.placement !== block.placement || next.order !== block.order || next.role !== block.role) break
        i++
      }
    }
    const joined = group.slice(start, i)
    if (!policy.structured || (!joined.length && block.text === block.text.trim())) {
      emit(block)
      continue
    }
    const text = [block, ...joined]
      .map((b) => b.text)
      .join('\n')
      .trim()
    if (text) emit(block, joined, blockMessages({ ...block, text }, policy))
  }
}

// Parse examples and measure static blocks once. Only the available history budget changes on tool rounds.
export function prepareLayout(...args: Parameters<typeof layoutSteps>) {
  const pack = finish(layoutSteps(...args))
  return (pending: Message[]) => finish(pack(pending))
}

export function* layoutSteps(
  system: SystemMessage,
  history: Message[],
  blocks: Block[],
  budget: Limits,
  meter?: TokenMeter,
  policy: PromptPolicy = { structured: false, midSystem: budget.midSystem, squash: false },
  omitted: ReadonlySet<number> = new Set(),
  projection?: PromptProjection,
  continuation?: OutgoingMessage,
) {
  const prepared: PreparedBlock[] = []
  const chunks = blocks.map((block) => ({ block, lines: blockMessages(block, policy) }))
  if (policy.structured)
    yield* prefetchMessages(
      chunks.flatMap(({ lines }) => lines),
      meter,
    )
  for (const { block, lines } of chunks) {
    let cost = 0
    if (policy.structured) {
      for (const line of lines) cost += yield* countMessage(line, meter)
    } else cost = (yield* countText(block.text, meter)) + 24
    prepared.push({ ...block, lines, cost })
  }
  const continuationCost = continuation ? yield* countMessage(continuation, meter) : 0
  return function* pack(pending: Message[]) {
    const pendingCost = pending.reduce((n, m) => n + messageCost(m), 0)
    const { chosen, start, historyCost } = yield* allocate(
      system,
      history,
      pendingCost + continuationCost,
      prepared,
      budget,
      meter,
      policy.structured,
      omitted,
    )
    const selected = prepared.filter((b) => chosen.has(b))
    // Attribute lore injections and chat markers to their editable parent block before merging messages.
    const blockTokens: Record<string, number> = Object.create(null)
    for (const b of selected) {
      const key = b.owner ?? b.id
      blockTokens[key] = (blockTokens[key] ?? 0) + b.cost
    }
    blockTokens.chatHistory = (blockTokens.chatHistory ?? 0) + historyCost + continuationCost
    const { before, after, depth } = place(selected, history.length - start, policy.structured, continuation)
    const lines: PromptPiece[] = []
    function emit(block: PreparedBlock, joined?: Block[], combined?: OutgoingMessage[]) {
      for (const message of combined ?? block.lines)
        lines.push({ message, block, joined, origin: combined ? block.lines[0] : undefined })
    }
    for (const block of before) emit(block)
    // Keep the original slots for depth injections even if a script removed
    // some public lines from the request. Removed lines consume no token budget.
    let filteredMessages = 0
    for (let i = start; i <= history.length; i++) {
      const group = depth.get(i - start)
      if (group) emitDepth(group, policy, emit)
      if (omitted.has(i)) filteredMessages++
      else if (i < history.length) lines.push({ message: history[i]!, historyIndex: i })
    }
    for (const block of after) if (block.id !== 'continueNudge') emit(block)
    if (continuation) lines.push({ message: continuation, historyIndex: history.length })
    for (const block of after) if (block.id === 'continueNudge') emit(block)
    const pieces = policy.squash ? squashSystem(lines) : lines
    const final = projection ? yield* projection(pieces) : pieces
    const filtered = new Set(omitted)
    const dropped = new Set<Block>()
    if (final !== pieces) {
      const kept = new Set(final.map((p) => p.historyIndex ?? p.block))
      for (const { block, joined, historyIndex } of pieces) {
        if (kept.has(historyIndex ?? block)) continue
        if (historyIndex !== undefined) {
          filteredMessages++
          filtered.add(historyIndex)
        } else if (block) {
          dropped.add(block)
          for (const child of joined ?? []) dropped.add(child)
        }
      }
      for (const key of Object.keys(blockTokens)) blockTokens[key] = 0
      for (const { message, block } of final) {
        const key = block?.owner ?? block?.id ?? 'chatHistory'
        blockTokens[key] = (blockTokens[key] ?? 0) + (yield* countMessage(message, meter))
      }
    }
    const { messages, positions, changedEnding } = adaptPrompt(
      system,
      final,
      pending.length ? { ...policy, prefix: false } : policy,
    )
    const placements: Placement[] = []
    const offset = Number(toolHeader(messages[0]))
    for (const [b, message] of positions) {
      const placed = {
        placement: b.placement,
        requested: b.role,
        role: messages[message + offset]!.role as PromptRole,
        message,
      }
      if (!b.lore)
        placements.push({
          ...placed,
          id: b.id,
          source: b.source,
          reason: b.reason,
          tokens: yield* countText(b.text, meter),
        })
      for (const a of [...(b.lore ?? []), ...(b.outlets ?? [])])
        placements.push({
          ...placed,
          id: 'lore',
          source: a.key,
          reason: a.reason,
          tokens: yield* countText(a.text, meter),
        })
    }
    let tokens = pendingCost
    for (const m of messages) tokens += yield* countMessage(m, meter)
    messages.push(...pending)
    if (tokens > budget.available)
      throw new DomainError('CONTEXT_BUDGET_EXCEEDED', {
        name: 'messages',
        tokens: tokens - budget.available,
      })
    return {
      messages,
      changedEnding,
      placements,
      blockTokens,
      tokens,
      omittedMessages: start,
      filteredMessages,
      filtered,
      effects: [
        ...new Set(
          selected
            .filter((b) => !dropped.has(b))
            .flatMap((b) => [...(b.lore ?? []), ...(b.outlets ?? [])].filter((a) => a.timed).map((a) => a.key)),
        ),
      ],
      excluded: prepared
        .filter((b) => !chosen.has(b) || dropped.has(b))
        .map((b) => ({ id: b.id, reason: dropped.has(b) ? 'hook' : 'budget' })),
    }
  }
}
