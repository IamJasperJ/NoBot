import type { Api, Message, Model } from '@earendil-works/pi-ai'
import { imageRefs } from '../chats/images.ts'
import { isDialogue } from './history.ts'
import type { TokenMeter } from './token-counter.ts'
import { finish, type Steps } from './work.ts'

// Estimate tokens from UTF-8 bytes to account for multilingual text, JSON, and tool arguments.
export function estimateBytes(bytes: number) {
  return Math.ceil(bytes / 2.5)
}

export function estimate(text: string) {
  return estimateBytes(Buffer.byteLength(text, 'utf8'))
}

export function textCost(text: string, meter?: TokenMeter) {
  return finish(countText(text, meter))
}

export function* countText(text: string, meter?: TokenMeter): Steps<number> {
  return (meter ? yield* meter.count(text) : undefined) ?? estimate(text)
}

// Keep protocol overhead, tool data and non-text blocks on the built-in estimator.
export function messageCost(message: Message, meter?: TokenMeter) {
  return finish(countMessage(message, meter))
}

export function* countMessage(message: Message, meter?: TokenMeter): Steps<number> {
  if (meter && message.role !== 'system' && !isDialogue(message)) meter = undefined
  const content = message.content
  let count = (meter?.chatCompletion ? 5 : 8) + 1600 * (imageRefs(message)?.length ?? 0)
  if ('name' in message && typeof message.name === 'string') count += 1 + (yield* countText(message.name, meter))
  if (typeof content === 'string') count += yield* countText(content, meter)
  else
    for (const block of content) {
      if (block.type === 'image') count += 1600
      else if (block.type === 'text') count += (yield* countText(block.text, meter)) + 2
      else count += estimate(JSON.stringify(block))
    }
  if (message.role === 'system' && message.toolsAdded) count += estimate(JSON.stringify(message.toolsAdded))
  if (message.role === 'toolResult') count += estimate(message.toolName + message.toolCallId)
  return count
}

// By default, reserve up to a quarter of the context window when building the prompt.
// Pi and the provider determine the actual output length.
function outputLimit(model: Model<Api>, window: number, requested?: number | null) {
  return Math.min(model.maxTokens, requested ?? Math.ceil(window / 4))
}

export function limits(model: Model<Api>, maxTokens?: number | null, window = model.contextWindow, structured = false) {
  const output = outputLimit(model, window, maxTokens)
  // Chat Completions reserves the assistant preamble. Estimated protocols retain the safety margin.
  const margin = structured ? 3 : Math.ceil(window * 0.05)
  const compat = model.compat
  return {
    window,
    output,
    margin,
    available: window - output - margin,
    midSystem:
      structured ||
      Boolean(compat && 'supportsMidConvoSystemMessages' in compat && compat.supportsMidConvoSystemMessages),
  }
}
export type Limits = ReturnType<typeof limits>
