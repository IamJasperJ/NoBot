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
import { type Calibration, localAllowance } from './calibration.ts'
import type { PromptRole } from './preset.ts'
import type { PromptProjection } from './projection.ts'
import type { TokenMeter } from './token-counter.ts'
import { finish, type Result } from './work.ts'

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
type Injection = { members: PreparedBlock[]; lines: OutgoingMessage[]; cost: number }
type DepthSlot = { full: Injection; fixed?: Injection }
type DepthPlan = Map<number, DepthSlot[]>
const reserved = (b: Block) => b.required || b.reserve

// Always reserve pending tool exchanges as a unit; only visible dialogue can be trimmed.
function* allocate(
  system: SystemMessage,
  history: Message[],
  pendingCost: number,
  blocks: PreparedBlock[],
  available: number,
  meter: TokenMeter | undefined,
  slots: DepthPlan | undefined,
  omitted: ReadonlySet<number>,
) {
  const structured = !!slots
  const chosen = new Set<Block>()
  let left = available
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
  // In chat completions each depth slot counts exactly as it will be sent,
  // including the shared framing of same-depth, same-role instructions.
  const optional: PreparedBlock[] = []
  for (const b of blocks) {
    if (structured && typeof b.placement === 'number') continue
    if (reserved(b)) {
      reserve(b.label || b.id, b.cost)
      chosen.add(b)
    } else optional.push(b)
  }
  if (slots)
    for (const group of slots.values())
      for (const { fixed } of group) {
        if (!fixed) continue
        const b = fixed.members[0]!
        reserve(b.label || b.id, fixed.cost)
        for (const member of fixed.members) chosen.add(member)
      }
  optional.sort((a, b) => b.priority - a.priority || (b.lorePriority ?? 0) - (a.lorePriority ?? 0))
  // A later example may rely on the opening dialogue. Never skip an
  // unaffordable example to send only its shorter successors.
  let examplesFit = true
  function fit(b: PreparedBlock) {
    if (b.example && !examplesFit) return
    if (b.cost <= left) {
      chosen.add(b)
      left -= b.cost
    } else if (b.example) examplesFit = false
  }
  function includeSlots(index: number) {
    const group = slots?.get(index)
    if (!group) return true
    for (let i = group.length - 1; i >= 0; i--) {
      const { full, fixed } = group[i]!
      if (full === fixed) continue
      const cost = full.cost - (fixed?.cost ?? 0)
      if (cost > left) return false
      left -= cost
      for (const b of full.members) chosen.add(b)
    }
    return true
  }
  // Always protect the newest input (or whole turn on single-system protocols).
  // Older dialogue and interleaved depth slots then share a single suffix cutoff.
  let historyCost = 0
  let remainingImages = 12
  let start = history.length
  if (!start) for (const b of optional) if (b.priority >= 75) fit(b)
  while (start > 0) {
    let from = start
    let amount = 0
    let images = 0
    // Filtered messages have no cost but still delimit adjacent injection slots.
    do {
      const m = history[--from]!
      if (omitted.has(from)) continue
      amount += yield* countMessage(m, meter)
      images += imageRefs(m)?.length ?? 0
      if (m.role === 'user') break
    } while (!structured && from > 0)
    if (start === history.length) {
      reserve('chatHistory', amount)
      for (const b of optional) if (b.priority >= 75) fit(b)
    } else if (amount > left || images > remainingImages) break
    else left -= amount
    historyCost += amount
    remainingImages -= images
    start = from
    if (start === history.length - 1 && !includeSlots(history.length)) break
    if (!includeSlots(start)) break
  }
  if (!history.length) includeSlots(0)
  for (const b of optional) if (b.priority < 75) fit(b)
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

// Keep original blocks for permission checks, receipts and timers. Mixed
// slots can shed optional text without removing a required persona or injection.
function injection(members: PreparedBlock[], policy: PromptPolicy): Injection {
  const first = members[0]!
  if (members.length === 1 && first.text === first.text.trim()) return { members, lines: first.lines, cost: first.cost }
  const text = members
    .map((b) => b.text)
    .join('\n')
    .trim()
  return { members, lines: text ? blockMessages({ ...first, text }, policy) : [], cost: 0 }
}

function* prepareSlots(depth: Map<number, PreparedBlock[]>, policy: PromptPolicy, meter?: TokenMeter) {
  const slots: DepthPlan = new Map()
  const pending: Injection[] = []
  for (const [index, group] of [...depth].sort(([a], [b]) => a - b)) {
    const list: DepthSlot[] = []
    for (let i = 0; i < group.length; ) {
      const start = i
      const block = group[i++]!
      while (i < group.length) {
        const next = group[i]!
        if (next.placement !== block.placement || next.order !== block.order || next.role !== block.role) break
        i++
      }
      const members = group.slice(start, i)
      const mandatory = members.filter(reserved)
      const full = injection(members, policy)
      const fixed =
        mandatory.length === members.length ? full : mandatory.length ? injection(mandatory, policy) : undefined
      list.push({ full, fixed })
      if (!full.cost) pending.push(full)
      if (fixed && fixed !== full && !fixed.cost) pending.push(fixed)
    }
    slots.set(index, list)
  }
  yield* prefetchMessages(
    pending.flatMap((slot) => slot.lines),
    meter,
  )
  for (const row of pending) for (const line of row.lines) row.cost += yield* countMessage(line, meter)
  return slots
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
  calibration?: Calibration,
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
  const layout = policy.structured ? place(prepared, history.length, true, continuation) : undefined
  const slots = layout ? yield* prepareSlots(layout.depth, policy, meter) : undefined
  const continuationCost = continuation ? yield* countMessage(continuation, meter) : 0
  function* assemble(pending: Message[], pendingCost: number, selection: Result<ReturnType<typeof allocate>>) {
    const { chosen, start, historyCost } = selection
    const selected = prepared.filter((b) => chosen.has(b))
    // Attribute lore injections and chat markers to their editable parent block before merging messages.
    const blockTokens: Record<string, number> = Object.create(null)
    for (const b of selected) {
      if (slots && typeof b.placement === 'number') continue
      const key = b.owner ?? b.id
      blockTokens[key] = (blockTokens[key] ?? 0) + b.cost
    }
    blockTokens.chatHistory = (blockTokens.chatHistory ?? 0) + historyCost + continuationCost
    const { before, after, depth } = layout ?? place(selected, history.length - start, false)
    const lines: PromptPiece[] = []
    function emit(block: PreparedBlock, joined?: Block[], combined?: OutgoingMessage[]) {
      for (const message of combined ?? block.lines)
        lines.push({ message, block, joined, origin: combined ? block.lines[0] : undefined })
    }
    for (const block of before) if (chosen.has(block)) emit(block)
    function emitSlots(group: DepthSlot[]) {
      for (const { full, fixed } of group) {
        const row = full.members.every((b) => chosen.has(b)) ? full : fixed
        if (!row) continue
        // Split one measured charge among its sources, without rounding each share independently.
        const total = row.members.reduce((sum, b) => sum + b.cost, 0)
        let weight = 0
        let billed = 0
        for (const b of row.members) {
          const key = b.owner ?? b.id
          weight += b.cost
          const amount = total ? Math.round((row.cost * weight) / total) : 0
          blockTokens[key] = (blockTokens[key] ?? 0) + amount - billed
          billed = amount
        }
        const [first, ...joined] = row.members
        emit(first!, joined, row.lines)
      }
    }
    // Required injections that precede the retained window sit at its leading edge.
    if (slots && start)
      for (const [index, group] of slots) {
        if (index >= start) break
        emitSlots(group)
      }

    // Keep the original slots for depth injections even if a script removed
    // some public lines from the request. Removed lines consume no token budget.
    let filteredMessages = 0
    for (let i = start; i <= history.length; i++) {
      const group = slots?.get(i)
      if (group) emitSlots(group)
      else if (!slots) for (const b of depth.get(i - start) ?? []) emit(b)
      if (omitted.has(i)) filteredMessages++
      else if (i < history.length) lines.push({ message: history[i]!, historyIndex: i })
    }
    for (const block of after) if (chosen.has(block) && block.id !== 'continueNudge') emit(block)
    if (continuation) lines.push({ message: continuation, historyIndex: history.length })
    for (const block of after) if (chosen.has(block) && block.id === 'continueNudge') emit(block)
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
  return function* pack(pending: Message[]) {
    const pendingCost = pending.reduce((n, m) => n + messageCost(m), 0)
    const allowance = () => localAllowance(budget.available, meter, pending.length ? undefined : calibration)
    const select = (available: number) =>
      allocate(system, history, pendingCost + continuationCost, prepared, available, meter, slots, omitted)
    let available = allowance()
    let selection = yield* select(available)
    // Raw history can reveal segmentation while allocating. Resolve it before
    // showing any candidate messages to the prompt filter.
    if (available > allowance()) {
      available = budget.available
      selection = yield* select(available)
    }
    let packed = yield* assemble(pending, pendingCost, selection)
    // A projection or provider merge can itself introduce a long run. Reuse the
    // filter's validated edits against the smaller suffix, just as on tool rounds.
    if (available > allowance()) {
      available = budget.available
      packed = yield* assemble(pending, pendingCost, yield* select(available))
    }
    if (packed.tokens > available)
      throw new DomainError('CONTEXT_BUDGET_EXCEEDED', { name: 'messages', tokens: packed.tokens - available })
    return { ...packed, calibration: available > budget.available ? calibration : undefined }
  }
}
