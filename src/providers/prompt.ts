import { type Api, contentText, type Message, type Model, type SystemMessage } from '@earendil-works/pi-ai'
import { imageRefs } from '../chats/images.ts'
import { localReply } from '../chats/message.ts'
import { DomainError } from '../i18n/index.ts'
import type { Block } from '../prompt/blocks.ts'
import type { GenerationPlan } from '../prompt/generation.ts'
import type { Preset } from '../prompt/preset.ts'
import { completionPayload } from './completions.ts'
import { type FormatPolicy, formatMessages } from './message-format.ts'
import type { ResolvedModel } from './models.ts'

export type OutgoingMessage = Message & { name?: string }
export type PromptPolicy = { structured: boolean; midSystem: boolean; squash: boolean; format?: FormatPolicy }

export function promptPolicy(model: Model<Api>, shared: boolean, preset: Preset): PromptPolicy {
  const supports = !!(
    model.compat &&
    'supportsMidConvoSystemMessages' in model.compat &&
    model.compat.supportsMidConvoSystemMessages
  )
  const automatic = !shared && (model.provider === 'compatible' || model.provider === 'openai' || supports)
  const structured =
    model.api === 'openai-completions' &&
    (preset.messageMode === 'preserve' || (preset.messageMode === 'auto' && automatic))
  return {
    structured,
    midSystem: structured || (preset.messageMode !== 'singleSystem' && supports),
    squash: structured && preset.squashSystemMessages,
  }
}

// A tool manifest is carried by Pi's first system message. It is not a wire message on its own.
export function toolHeader(item: Message | undefined) {
  return item?.role === 'system' && !contentText(item.content) && !item.sections
}

function message(role: Block['role'], text: string): OutgoingMessage {
  return role === 'assistant' ? localReply(text, 0) : { role, content: text, timestamp: 0 }
}

// A dialogue is one budget unit. Lines preceding the first byline belong to its speaker.
export function exampleMessages(text: string, example: NonNullable<Block['example']>): OutgoingMessage[] {
  const { marker, user, actors, grouped } = example
  const hasMarker = !!marker && text.startsWith(`${marker}\n`)
  const dialogue = hasMarker ? text.slice(marker.length + 1) : text
  const result: OutgoingMessage[] = hasMarker ? [message('system', marker)] : []
  const names = [user, ...actors]
  let current: string | undefined
  let lines: string[] = []
  function flush() {
    if (current === undefined) return
    const body = lines.join('\n').replace(`${current}:`, '').trim()
    if (body)
      result.push({
        role: 'system',
        content: grouped ? `${current}: ${body}` : body,
        timestamp: 0,
        name: current === user ? 'example_user' : 'example_assistant',
      })
    lines = []
  }
  for (const line of dialogue.split(/\r?\n/)) {
    const name = names.find((n) => line.startsWith(`${n}:`))
    if (name !== undefined && name !== current) {
      flush()
      current = name
    }
    lines.push(line)
  }
  flush()
  return result
}

export type PromptPiece = { message: OutgoingMessage; block?: Block; joined?: Block[] }

const standalone = new Set(['newChat', 'newGroupChat', 'groupNudge', 'dialogueExamples'])

// The transcript retains its semantic order until this projection. Placement indices refer to the projected array.
export function adaptPrompt(system: SystemMessage, pieces: PromptPiece[], policy: PromptPolicy) {
  let messages: OutgoingMessage[] = []
  const positions = new Map<Block, number>()
  const head = { ...system }
  if (contentText(head.content) || head.sections) messages.push(head)
  let previous: PromptPiece | undefined
  for (const piece of pieces) {
    const { block } = piece
    let next = piece.message
    const last = messages.at(-1)
    const leading = block?.placement === 'before' && next.role === 'system' && (!last || last === head)
    if (!policy.structured && leading) {
      if (!last) messages.push(head)
      head.content = [contentText(head.content), contentText(next.content)].filter(Boolean).join('\n\n')
    } else {
      if (next.role === 'system' && !policy.midSystem) next = { role: 'user', content: next.content, timestamp: 0 }
      const join =
        policy.squash &&
        block &&
        previous?.block &&
        next.role === 'system' &&
        last?.role === 'system' &&
        !next.name &&
        !last.name &&
        !standalone.has(block.id) &&
        !standalone.has(previous.block.id)
      if (join && last?.role === 'system') {
        messages[messages.length - 1] = {
          ...last,
          content: `${contentText(last.content)}\n${contentText(next.content)}`,
        }
      } else if (
        !policy.structured &&
        next.role === 'user' &&
        last?.role === 'user' &&
        (block || (previous?.block && !imageRefs(last)))
      ) {
        const host = block ? last : next
        const content =
          typeof host.content === 'string' ? [{ type: 'text' as const, text: host.content }] : host.content
        messages[messages.length - 1] = {
          ...host,
          content: block
            ? [...content, { type: 'text', text: `\n${contentText(next.content)}` }]
            : [{ type: 'text', text: `${contentText(last.content)}\n` }, ...content],
        }
      } else {
        messages.push(next)
      }
    }
    if (block && !positions.has(block)) positions.set(block, messages.length - 1)
    for (const joined of piece.joined ?? []) positions.set(joined, messages.length - 1)
    previous = piece
  }
  if (policy.format) messages = formatMessages(messages, positions, policy.format)
  // The provider folds declarations into request.tools. Keep public indices independent of the Pi header.
  const first = messages[0]
  if ((head.toolsAdded?.length || head.toolsRemoved?.length) && first !== head) {
    if (first?.role === 'system') messages[0] = { ...head, ...first }
    else messages.unshift(head)
  }
  return { messages, positions }
}

export function blockMessages(block: Block, policy: PromptPolicy) {
  const text = policy.structured ? block.text.replaceAll('\r', '') : block.text.trim()
  if (policy.structured && block.example && block.role === 'system') return exampleMessages(text, block.example)
  return [message(block.role, text)]
}
// Pi serializes tools, images and provider extensions. Chat Completions name metadata
// belongs to the projected dialogue only, never to the private tool transcript.
export function applyMessageNames(payload: unknown, messages: readonly OutgoingMessage[]) {
  if (!messages.some((m) => m.name)) return
  if (!payload || typeof payload !== 'object' || !('messages' in payload) || !Array.isArray(payload.messages))
    throw new DomainError('INVALID_PROMPT_PAYLOAD')
  let index = 0
  for (const message of messages) {
    if (message.role === 'toolResult') break
    if (toolHeader(message)) continue
    if (message.name) {
      const item = payload.messages[index]
      if (!item || item.role !== message.role) throw new DomainError('INVALID_PROMPT_PAYLOAD')
      item.name = message.name
    }
    index++
  }
}

// Preview the first compatible request without loading any secret, raw tool results or image bytes.
export function requestParams(
  model: ResolvedModel,
  plan: GenerationPlan,
  system: SystemMessage,
): Record<string, unknown> | undefined {
  if (model.provider !== 'compatible') return
  const tools = system.toolsAdded?.map(({ name, description, parameters }) => ({
    type: 'function',
    function: { name, description, parameters },
  }))
  return completionPayload(
    {
      model: model.id,
      stream: true,
      stream_options: { include_usage: true },
      max_tokens: plan.budget.output,
      ...(plan.options.temperature !== undefined ? { temperature: plan.options.temperature } : {}),
      ...plan.options.samplingParams,
      ...(tools?.length ? { tools } : {}),
    },
    model.requestFields,
    plan.completion,
  )
}
