import type { Api, Message, Model } from '@earendil-works/pi-ai'
import { imageRefs } from '../chats/images.ts'
import { isDialogue } from './history.ts'
import type { TokenMeter } from './token-counter.ts'

// Estimate tokens from UTF-8 bytes to account for multilingual text, JSON, and tool arguments.
export function estimateBytes(bytes: number) {
  return Math.ceil(bytes / 2.5)
}

export function estimate(text: string) {
  return estimateBytes(Buffer.byteLength(text, 'utf8'))
}

export function textCost(text: string, meter?: TokenMeter) {
  return meter?.measure(text) ?? estimate(text)
}

// Keep protocol overhead, tool data and non-text blocks on the built-in estimator.
export function messageCost(message: Message, meter?: TokenMeter) {
  if (meter && message.role !== 'system' && !isDialogue(message)) meter = undefined
  const content = message.content
  let count = 8 + 1600 * (imageRefs(message)?.length ?? 0)
  if (typeof content === 'string') count += textCost(content, meter)
  else
    for (const block of content) {
      if (block.type === 'image') count += 1600
      else if (block.type === 'text') count += textCost(block.text, meter) + 2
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

export function limits(model: Model<Api>, maxTokens?: number | null, window = model.contextWindow) {
  const output = outputLimit(model, window, maxTokens)
  const margin = Math.ceil(window * 0.05)
  const compat = model.compat
  return {
    window,
    output,
    margin,
    available: window - output - margin,
    midSystem: Boolean(compat && 'supportsMidConvoSystemMessages' in compat && compat.supportsMidConvoSystemMessages),
  }
}
export type Limits = ReturnType<typeof limits>
