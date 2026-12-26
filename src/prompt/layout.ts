import { contentText, type Message, type SystemMessage } from '@earendil-works/pi-ai'
import { imageRefs } from '../chats/images.ts'
import { localReply } from '../chats/message.ts'
import { DomainError } from '../i18n/index.ts'
import type { Block } from './blocks.ts'
import { type Limits, messageCost, textCost } from './budget.ts'
import type { PromptRole } from './preset.ts'
import type { TokenMeter } from './token-counter.ts'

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
function cost(block: Block, meter?: TokenMeter) {
  return textCost(block.text, meter) + 24
}

// Keep recent turns intact and reserve space for pending tool calls and their results as a unit.
function allocate(
  system: SystemMessage,
  history: Message[],
  pendingCost: number,
  blocks: Block[],
  budget: Limits,
  meter?: TokenMeter,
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
  reserve('system', messageCost(system, meter))
  reserve('tools', pendingCost)
  for (const b of blocks)
    if (b.required) {
      reserve(b.id, cost(b, meter))
      chosen.add(b)
    }
  const optional = blocks
    .filter((b) => !b.required)
    .sort((a, b) => b.priority - a.priority || (b.lorePriority ?? 0) - (a.lorePriority ?? 0))
  function fit(b: Block) {
    const size = cost(b, meter)
    if (size <= left) {
      chosen.add(b)
      left -= size
    }
  }
  // Reserve the current input before fitting pinned examples, lore, and other high-priority blocks.
  // Limit images even in large contexts. Trim whole turns so the current input keeps all its attachments.
  let remainingImages = 12
  let start = history.length
  while (start > 0) {
    let from = start
    let amount = 0
    let images = 0
    do {
      const m = history[--from]!
      amount += messageCost(m, meter)
      images += imageRefs(m)?.length ?? 0
      if (m.role === 'user') break
    } while (from > 0)
    if (start === history.length) {
      reserve('chatHistory', amount)
      for (const b of optional) if (b.priority >= 75) fit(b)
    } else if (amount > left || images > remainingImages) break
    else left -= amount
    remainingImages -= images
    start = from
  }
  for (const b of optional) if (b.priority < 75 || !history.length) fit(b)
  return { chosen, start }
}

function place(blocks: Block[], length: number) {
  const before: Block[] = [],
    after: Block[] = []
  const depth = new Map<number, Block[]>()
  for (const block of blocks) {
    if (block.placement === 'before') before.push(block)
    else if (block.placement === 'after') after.push(block)
    else {
      const i = Math.max(0, length - block.placement)
      const list = depth.get(i) ?? []
      list.push(block)
      depth.set(i, list)
    }
  }
  for (const list of depth.values()) list.sort((a, b) => a.order - b.order)
  return { before, after, depth }
}

// Some providers move all system messages to the front.
// Preserve placement by changing the role only when needed and record the change in the report.
export function layout(
  system: SystemMessage,
  history: Message[],
  pending: Message[],
  blocks: Block[],
  budget: Limits,
  meter?: TokenMeter,
) {
  // Never send private tool exchanges to a text counter.
  const pendingCost = pending.reduce((n, m) => n + messageCost(m), 0)
  const { chosen, start } = allocate(system, history, pendingCost, blocks, budget, meter)
  const retained = history.slice(start)
  const selected = blocks.filter((b) => chosen.has(b))
  const { before, after, depth } = place(selected, retained.length)
  const head = { ...system }
  const messages: Message[] = [head]
  const placements: Placement[] = []
  function emit(b: Block) {
    let role = b.role
    if (role === 'system' && messages.length === 1 && b.placement === 'before') {
      head.content = [contentText(head.content), b.text].filter(Boolean).join('\n\n')
    } else {
      if (role === 'system' && !budget.midSystem) role = 'user'
      const text = b.text
      const last = messages.at(-1)
      if (role === 'assistant') messages.push(localReply(text, 0))
      else if (role === 'user' && last?.role === 'user') {
        const content =
          typeof last.content === 'string' ? [{ type: 'text' as const, text: last.content }] : last.content
        messages[messages.length - 1] = { ...last, content: [...content, { type: 'text', text: `\n${text}` }] }
      } else messages.push({ role, content: text, timestamp: 0 })
    }
    const placed = { placement: b.placement, requested: b.role, role, message: messages.length - 1 }
    if (!b.lore)
      placements.push({ ...placed, id: b.id, source: b.source, reason: b.reason, tokens: textCost(b.text, meter) })
    for (const a of [...(b.lore ?? []), ...(b.outlets ?? [])])
      placements.push({ ...placed, id: 'lore', source: a.key, reason: a.reason, tokens: textCost(a.text, meter) })
  }
  before.forEach(emit)
  for (let i = 0; i <= retained.length; i++) {
    depth.get(i)?.forEach(emit)
    const item = retained[i]
    if (!item) continue
    const prev = messages.at(-1)
    if (
      item.role === 'user' &&
      prev?.role === 'user' &&
      !imageRefs(prev) &&
      placements.at(-1)?.message === messages.length - 1
    ) {
      const content = typeof item.content === 'string' ? [{ type: 'text' as const, text: item.content }] : item.content
      messages[messages.length - 1] = {
        ...item,
        content: [{ type: 'text', text: `${contentText(prev.content)}\n` }, ...content],
      }
    } else messages.push(item)
  }
  after.forEach(emit)
  // Omit the empty system placeholder from previews and requests when a preset clears all system text.
  if (!contentText(head.content) && !head.toolsAdded?.length && !head.toolsRemoved?.length && !head.sections) {
    messages.shift()
    for (const item of placements) item.message--
  }
  const tokens = messages.reduce((sum, m) => sum + messageCost(m, meter), pendingCost)
  messages.push(...pending)
  if (tokens > budget.available)
    throw new DomainError('CONTEXT_BUDGET_EXCEEDED', {
      name: 'messages',
      tokens: tokens - budget.available,
    })
  return {
    messages,
    placements,
    tokens,
    omittedMessages: start,
    effects: [
      ...new Set(
        selected.flatMap((b) => [...(b.lore ?? []), ...(b.outlets ?? [])].filter((a) => a.timed).map((a) => a.key)),
      ),
    ],
    excluded: blocks.filter((b) => !chosen.has(b)).map((b) => ({ id: b.id, reason: 'budget' })),
  }
}
