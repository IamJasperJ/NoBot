import { contentText, type Message, type SystemMessage } from '@earendil-works/pi-ai'
import type { ModelCompatibility, RequestAdjustment } from '../../shared/endpoints.ts'
import type { PromptAnswer } from '../../shared/prompt-channel.ts'
import { imageRefs } from '../chats/images.ts'
import { localReply } from '../chats/message.ts'
import { DomainError } from '../i18n/index.ts'
import type { Block } from '../prompt/blocks.ts'
import type { GenerationPlan } from '../prompt/generation.ts'
import type { Preset } from '../prompt/preset.ts'
import { thinkingActive, usesCompletionControls } from './compatibility.ts'
import { completionPayload } from './completions.ts'
import { type FormatPolicy, formatMessages } from './message-format.ts'
import type { ResolvedModel } from './models.ts'
import { describeRequest } from './wire.ts'

export type OutgoingMessage = Message & { name?: string; prefix?: boolean }
export type PromptPolicy = {
  structured: boolean
  midSystem: boolean
  squash: boolean
  format?: FormatPolicy
  prefix?: boolean
  lastAssistant?: ModelCompatibility['lastAssistant']
}

export function promptPolicy(model: ResolvedModel, shared: boolean, preset: Preset): PromptPolicy {
  const supports = !!(
    model.compat &&
    'supportsMidConvoSystemMessages' in model.compat &&
    model.compat.supportsMidConvoSystemMessages
  )
  const automatic =
    !shared &&
    (model.provider === 'compatible' ||
      model.provider === 'openai' ||
      model.compatibility?.protocol === 'deepseek' ||
      supports)
  const structured =
    model.api === 'openai-completions' &&
    (preset.messageMode === 'preserve' || (preset.messageMode === 'auto' && automatic))
  return {
    structured,
    midSystem: structured || (preset.messageMode !== 'singleSystem' && supports),
    squash: structured && preset.squashSystemMessages,
    prefix: model.compatibility?.protocol === 'deepseek',
    lastAssistant: model.compatibility?.lastAssistant,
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

export type PromptPiece = {
  historyIndex?: number
  message: OutgoingMessage
  block?: Block
  joined?: Block[]
  origin?: OutgoingMessage
}

const standalone = new Set(['newChat', 'newGroupChat', 'groupNudge', 'dialogueExamples'])

// 预设的合并选项先于面板回调。保留全部来源以便校验权限、标注位置和重放工具轮。
export function squashSystem(pieces: PromptPiece[]) {
  const result: PromptPiece[] = []
  for (const piece of pieces) {
    const { message, block } = piece
    const previous = result.at(-1)
    if (
      !previous?.block ||
      !block ||
      previous.message.role !== 'system' ||
      message.role !== 'system' ||
      previous.message.name ||
      message.name ||
      standalone.has(block.id) ||
      standalone.has(previous.block.id)
    ) {
      result.push(piece)
      continue
    }
    // 只改本次布局产生的片段，不改静态提示块持有的消息。
    previous.origin ??= previous.message
    previous.message = {
      ...previous.message,
      content: `${contentText(previous.message.content)}\n${contentText(message.content)}`,
    }
    previous.joined ??= []
    previous.joined.push(block, ...(piece.joined ?? []))
  }
  return result
}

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
      if (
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
  // A preset block, a history row or a continuation can become the final turn.
  // Apply this to the projected transcript only, before Pi appends tool exchanges.
  const last = messages.at(-1)
  const changedEnding =
    policy.format?.mode !== 'single' &&
    policy.lastAssistant === 'user' &&
    last?.role === 'assistant' &&
    last.content.every((part) => part.type === 'text')
  if (changedEnding) {
    messages[messages.length - 1] = {
      role: 'user',
      content: contentText(last.content),
      timestamp: last.timestamp,
      ...(last.name && { name: last.name }),
    }
  }
  // Group after the role conversion so strict processing cannot leave two
  // neighboring user turns or relabel an earlier assistant in the same group.
  if (policy.format) messages = formatMessages(messages, positions, policy.format)
  // History alone never requests prefix completion. The final prompt block must
  // survive budgeting and formatting, with no pending tool declarations.
  const tail = messages.at(-1)
  if (
    policy.prefix &&
    !head.toolsAdded?.length &&
    pieces.at(-1)?.block &&
    tail?.role === 'assistant' &&
    tail.content.every((part) => part.type === 'text') &&
    contentText(tail.content).trim()
  )
    messages[messages.length - 1] = { ...tail, prefix: true }
  // The provider folds declarations into request.tools. Keep public indices independent of the Pi header.
  const first = messages[0]
  if ((head.toolsAdded?.length || head.toolsRemoved?.length) && first !== head) {
    if (first?.role === 'system') messages[0] = { ...head, ...first }
    else messages.unshift(head)
  }
  return { messages, positions, changedEnding }
}

export function blockMessages(block: Block, policy: PromptPolicy) {
  const text = policy.structured ? block.text.replaceAll('\r', '') : block.text.trim()
  if (policy.structured && block.example && block.role === 'system') return exampleMessages(text, block.example)
  const line = message(block.role, text)
  if (block.name) line.name = block.name
  return [line]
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
function requestParams(
  model: ResolvedModel,
  plan: GenerationPlan,
  system: SystemMessage,
  adjustments?: RequestAdjustment[],
): Record<string, unknown> | undefined {
  if (!usesCompletionControls(model)) return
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
    model.compatibility,
    model.published ? undefined : adjustments,
  )
}

export function prepareRequest(
  model: ResolvedModel,
  plan: GenerationPlan,
  system: SystemMessage,
  base: PromptPolicy,
  names: Omit<FormatPolicy, 'mode'>,
) {
  const controls = [...plan.adjustments]
  let params = requestParams(model, plan, system, controls)
  const thinking = params ? thinkingActive(params) : plan.thinking !== 'off'
  const mode = plan.completion.processing || (base.prefix && base.structured ? 'semi_tools' : '')
  if (mode && !base.structured) plan.unsupported.push('processing')
  const policy: PromptPolicy = {
    ...base,
    ...(model.compatibility?.userWhileThinking && thinking && { lastAssistant: 'user' }),
    ...(mode && base.structured && { format: { mode, ...names } }),
  }
  function describe({ messages, changedEnding }: { messages: OutgoingMessage[]; changedEnding: boolean }) {
    const sent = describeRequest(model, params ?? plan.stops.native({}), messages.at(-1))
    const adjustments = [...controls]
    if (changedEnding) adjustments.push({ field: 'lastRole', from: 'assistant', to: 'user' })
    return { sent, adjustments }
  }
  // Member previews expose the applied policy, never an owner's custom body or endpoint.
  function update(values: NonNullable<Extract<PromptAnswer, { stage: 'prompt' }>['controls']>) {
    const current = params
    if (
      !current ||
      model.published ||
      Object.keys(values).some((key) => !(key in current) || Object.hasOwn(model.requestFields?.body ?? {}, key))
    )
      throw new DomainError('PLUGIN_PROMPT_FAILED')
    const { temperature, stop, ...sampling } = values
    if (stop) plan.stops.replace(stop)
    if (temperature !== undefined) plan.options.temperature = temperature
    if (Object.keys(sampling).length) plan.options.samplingParams = { ...plan.options.samplingParams, ...sampling }
    controls.length = plan.adjustments.length
    params = requestParams(model, plan, system, controls)
  }
  return {
    policy,
    get params() {
      return model.published ? undefined : params
    },
    describe,
    update,
  }
}
