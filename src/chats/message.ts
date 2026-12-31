import { type AssistantMessage, contentText, type Message } from '@earendil-works/pi-ai'
import { DomainError } from '../i18n/index.ts'
import type { PromptReport } from '../prompt/compile.ts'
import type { PromptState } from '../prompt/dialogue-view.ts'
import type { LoreEffects } from '../prompt/store.ts'
import type { VariableChange } from '../variables/schema.ts'
import type { ChatParticipant } from './participant.ts'

export interface Reply {
  reports?: PromptReport[]
  promptState?: PromptState
  separator?: string
  siblings?: Pick<Reply, 'steps' | 'original'>[]
  original?: string
  loreEffects?: LoreEffects
  variableWrites?: VariableChange[]
  speaker?: ChatParticipant
  steps: Message[]
}

export interface ReplyInfo {
  model: string
  input: number
  output: number
  cacheRead: number
  cacheWrite?: number
  reasoning?: number
  tools: string[]
  truncated: boolean
}

// Greetings and imported replies have no provider response and incur no model usage.
export function localReply(text: string, timestamp = Date.now()): AssistantMessage {
  return {
    role: 'assistant',
    content: [{ type: 'text', text }],
    api: 'nobot',
    provider: 'nobot',
    model: 'local',
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    timestamp,
    stopReason: 'stop',
  }
}

// A partial breakdown cannot describe a whole reply with several tool rounds or continuations.
function sumKnown(first?: number, second?: number) {
  return first === undefined || second === undefined ? undefined : first + second
}

// Expose usage and tool names in the message API. Keep reasoning text, tool arguments and raw responses local.
export function packReply(steps: Message[], localGallery = false) {
  const reply = steps.at(-1)
  if (reply?.role !== 'assistant') throw new DomainError('CHARACTER_REPLY_REQUIRED')
  const text = contentText(reply.content)
  if (!text.trim() && !(localGallery && reply.provider === 'nobot' && steps.length === 1))
    throw new DomainError('EMPTY_MODEL_REPLY')
  const info: ReplyInfo = {
    model: `${reply.provider}/${reply.model}`,
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    reasoning: 0,
    tools: [],
    truncated: reply.stopReason === 'length',
  }
  const transcript = JSON.stringify(
    steps.map((step) => {
      if (step.role === 'toolResult') {
        info.tools.push(step.toolName)
        return step
      }
      if (step.role !== 'assistant') throw new DomainError('INVALID_REPLY_STEPS')
      info.input += step.usage.input
      info.output += step.usage.output
      info.cacheRead += step.usage.cacheRead
      info.cacheWrite = sumKnown(info.cacheWrite, step.usage.cacheWrite)
      info.reasoning = sumKnown(info.reasoning, step.usage.reasoning)
      return { ...step, diagnostics: undefined }
    }),
  )
  return { text, time: reply.timestamp, transcript, info: reply.provider === 'nobot' ? null : JSON.stringify(info) }
}

// Keep continuations in one reply. Preserve tool call and result pairs and discard stale signatures.
export function extendReply(previous: Message[], additional: Message[], separator = '') {
  const old = previous.at(-1)
  const last = additional.at(-1)
  if (old?.role !== 'assistant' || last?.role !== 'assistant') throw new DomainError('CHARACTER_REPLY_REQUIRED')
  const prefix = contentText(old.content)
  const text = prefix + (prefix.endsWith(' ') ? '' : separator) + contentText(last.content)
  if (text.length > 80000) throw new DomainError('CONTINUATION_TOO_LONG')
  const usage = structuredClone(last.usage)
  if (old.provider !== 'nobot') usage.reasoning = sumKnown(old.usage.reasoning, usage.reasoning)
  for (const key of ['input', 'output', 'cacheRead', 'cacheWrite', 'totalTokens'] as const) usage[key] += old.usage[key]
  for (const key of ['input', 'output', 'cacheRead', 'cacheWrite', 'total'] as const)
    usage.cost[key] += old.usage.cost[key]
  const joined: AssistantMessage = { ...last, usage, content: [{ type: 'text', text }] }
  delete joined.responseId
  return packReply([...previous.slice(0, -1), ...additional.slice(0, -1), joined])
}

export function readSteps(raw: unknown): Message[] {
  if (typeof raw !== 'string') throw new DomainError('MISSING_REPLY_TRANSCRIPT')
  const steps: unknown = JSON.parse(raw)
  if (
    !Array.isArray(steps) ||
    steps.at(-1)?.role !== 'assistant' ||
    !steps.every((m) => (m?.role === 'assistant' || m?.role === 'toolResult') && Array.isArray(m.content))
  ) {
    throw new DomainError('INVALID_REPLY_TRANSCRIPT')
  }
  return steps
}
