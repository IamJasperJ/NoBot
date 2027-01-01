import { contentText, type Message } from '@earendil-works/pi-ai'
import { effortLevels } from '../../shared/endpoints.ts'
import type { PromptFilter, PromptRow } from '../../shared/prompt-channel.ts'
import { stopSequences } from '../../shared/stops.ts'
import { imageRefs } from '../chats/images.ts'
import type { HistorySource } from '../chats/transcript.ts'
import { DomainError } from '../i18n/index.ts'
import { publicTemplate } from '../macros/engine.ts'
import type { OutgoingMessage, PromptPiece, prepareRequest } from '../providers/prompt.ts'
import type { PromptChange } from './customize.ts'
import type { PromptState } from './dialogue-view.ts'
import { compute } from './work.ts'

interface FilterInput {
  changes?: PromptChange[]
  state?: PromptState
  allowVariables?: boolean
  filter: PromptFilter
  speaker: number
  final: boolean
  previous: Message[]
  source?: HistorySource
  indices: number[]
  windowStart?: number
  shared: boolean
  continuing: boolean
  request: ReturnType<typeof prepareRequest>
}

function invalid(): never {
  throw new DomainError('PLUGIN_PROMPT_FAILED')
}

// 只公开协议中可识别的控制字段，禁止把自定义请求体、鉴权、工具或图片交给页面。
function settings(params: FilterInput['request']['params']) {
  const controls: Record<string, unknown> = {}
  if (!params) return controls
  for (const key of [
    'temperature',
    'max_tokens',
    'max_completion_tokens',
    'frequency_penalty',
    'presence_penalty',
    'top_p',
    'top_k',
    'top_a',
    'min_p',
    'repetition_penalty',
    'n',
    'seed',
  ]) {
    if (typeof params[key] === 'number' && Number.isFinite(params[key])) controls[key] = params[key]
  }
  if (typeof params.model === 'string') controls.model = params.model
  if (typeof params.stream === 'boolean') controls.stream = params.stream
  if (typeof params.include_reasoning === 'boolean') controls.include_reasoning = params.include_reasoning
  if (effortLevels.some((e) => e === params.reasoning_effort)) controls.reasoning_effort = params.reasoning_effort
  if (params.stop !== undefined && stopSequences.safeParse(params.stop).success) controls.stop = params.stop
  return controls
}

function row({ message, block, historyIndex, joined }: PromptPiece, input: FilterInput): PromptRow {
  if (message.role === 'toolResult') return invalid()
  const role = message.role
  const position = historyIndex === undefined ? undefined : input.indices[historyIndex]
  const original = position === undefined ? undefined : input.previous[position]
  const id = original && input.source?.ids.get(original)
  if (id && input.windowStart && id < input.windowStart) {
    const offset = input.source!.offsets?.get(original!)
    if (offset === undefined) return invalid()
    return { role, position: input.source!.total - offset - 1 }
  }
  // 所有非公开源只传位置和角色。所有合并来源都可见才能展示合并后的正文。
  if (
    block &&
    (input.shared ||
      [block, ...(joined ?? [])].some(
        (b) =>
          b.presetText === undefined ||
          (b.text !== b.presetText && !publicTemplate(b.presetText, !!input.allowVariables, !!input.windowStart)),
      ))
  )
    return { role, readonly: true }
  return {
    role,
    content: contentText(message.content),
    ...(message.name && { name: message.name }),
    ...(block?.locked || joined?.some((b) => b.locked) || imageRefs(message)?.length ? { readonly: true } : {}),
  }
}

// 只在首轮布局完成后请求一次投影。工具轮会收紧预算，按原消息身份重用已验证的结果。
export function promptProjection(input: FilterInput) {
  const edits = new Map<OutgoingMessage, { original: PromptPiece; text: string | null }>()
  let ready = false
  return function* project(pieces: PromptPiece[]) {
    if (!ready) {
      const messages = pieces.map((p) => row(p, input))
      const response = yield* compute(invalid, (signal) =>
        input.filter(
          {
            stage: 'prompt',
            speaker: input.speaker,
            final: input.final,
            messages,
            params: settings(input.request.params),
          },
          signal,
        ),
      )
      if (response.stage !== 'prompt') return invalid()
      for (const { index, text } of response.edits) {
        const target = messages[index]
        const piece = pieces[index]
        if (!target || !piece || target.readonly || (target.content === undefined && text !== null)) return invalid()
        if (
          text === null &&
          (piece.block?.required ||
            piece.joined?.some((b) => b.required) ||
            (piece.historyIndex !== undefined && piece.historyIndex >= input.indices.length - Number(input.continuing)))
        )
          return invalid()
        if (input.changes && input.state && target.content !== text)
          input.changes.push({
            plugin: input.state.plugin,
            action: text === null ? 'remove' : 'change',
            block: piece.block?.id ?? `message/${index}`,
            before: target.content?.length,
            after: text?.length ?? 0,
          })
        edits.set(piece.origin ?? piece.message, { original: piece, text })
      }
      if (response.controls) {
        input.request.update(response.controls)
        if (input.changes && input.state)
          for (const key of Object.keys(response.controls))
            input.changes.push({ plugin: input.state.plugin, action: 'parameter', block: key })
      }
      if (input.state && response.dialogue) input.state.dialogue = response.dialogue
      ready = true
    }
    if (!edits.size) return pieces
    const result: PromptPiece[] = []
    for (const piece of pieces) {
      const change = edits.get(piece.origin ?? piece.message)
      if (!change) {
        result.push(piece)
        continue
      }
      const { text } = change
      if (
        change.original.message !== piece.message &&
        contentText(change.original.message.content) !== contentText(piece.message.content)
      )
        return invalid()
      if (text !== null) {
        const original = piece.message
        if (original.role === 'toolResult' || !text.trim()) return invalid()
        const message: OutgoingMessage =
          original.role === 'assistant'
            ? { ...original, content: [{ type: 'text', text }] }
            : { ...original, content: text }
        result.push({ ...piece, message })
      }
    }
    return result
  }
}
export type PromptProjection = ReturnType<typeof promptProjection>
