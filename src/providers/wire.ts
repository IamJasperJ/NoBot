import {
  controlNames,
  type WireRequest,
  type WireResponse,
  wireRequest,
  wireResponse,
} from '../../shared/generation.ts'
import { record } from './compatibility.ts'
import type { ResolvedModel } from './models.ts'

export function outputLimit(payload: Record<string, unknown>) {
  const config = record(payload.generationConfig ?? payload.config)
  const limit =
    payload.max_tokens ?? payload.max_completion_tokens ?? payload.max_output_tokens ?? config?.maxOutputTokens
  if (typeof limit === 'number' && Number.isSafeInteger(limit) && limit > 0) return limit
}

export function describeRequest(
  model: ResolvedModel,
  payload: Record<string, unknown>,
  last?: { role: string; prefix?: boolean },
): WireRequest {
  const { api, role } = wireRequest.shape
  const config = record(payload.generationConfig ?? payload.config)
  const rows = payload.messages ?? payload.contents ?? payload.input
  const tail = Array.isArray(rows)
    ? record(model.api === 'anthropic-messages' ? rows.findLast((m) => record(m)?.role !== 'system') : rows.at(-1))
    : undefined
  const speaker = tail?.role ?? last?.role
  return {
    protocol: model.compatibility?.protocol ?? 'native',
    api: api.safeParse(model.api).data ?? 'other',
    stream: payload.stream !== false,
    role: role.unwrap().safeParse(speaker === 'model' ? 'assistant' : speaker === 'toolResult' ? 'tool' : speaker).data,
    output: outputLimit(payload),
    prefix: (tail?.prefix ?? last?.prefix) === true,
    controls: controlNames.filter(
      (k) =>
        payload[k] !== undefined ||
        config?.[k] !== undefined ||
        (k === 'stop' && (payload.stop_sequences !== undefined || config?.stopSequences !== undefined)),
    ),
  }
}

// One observation per request, including a fresh counter set for every tool round.
export interface WireObserver {
  sent(request: WireRequest): void
  receiving(response: WireResponse): void
}

export function newResponse(format: WireResponse['format']): WireResponse {
  return {
    format,
    textDeltas: 0,
    thinkingDeltas: 0,
    textChars: 0,
    thinkingChars: 0,
    visible: false,
    invalidEvents: 0,
  }
}

export function observeCompletion(stats: WireResponse, payload: unknown) {
  const choices = record(payload)?.choices
  if (!Array.isArray(choices)) {
    if (record(payload)?.error) stats.invalidEvents++
    return
  }
  const choice = record(choices[0])
  if (!choice) return
  if (choice.finish_reason != null)
    stats.finish = wireResponse.shape.finish.safeParse(choice.finish_reason).data ?? 'other'
  const delta = record(choice.delta ?? choice.message)
  if (!delta) return
  observeText(stats, delta.content, false)
  const thinking = delta.reasoning_content || delta.reasoning || delta.thinking
  if (typeof thinking === 'string') observeText(stats, thinking, true)
}

function observeText(stats: WireResponse, text: unknown, thinking: boolean) {
  if (text == null || text === '') return
  if (typeof text !== 'string') {
    stats.invalidEvents++
    return
  }
  if (thinking) {
    stats.thinkingDeltas++
    stats.thinkingChars += text.length
  } else {
    stats.textDeltas++
    stats.textChars += text.length
    if (!stats.visible && /\S/.test(text)) stats.visible = true
  }
}

// Pi exposes parsed provider events before its message normalization. Observe
// in place: no second SSE parser, stream buffer or copy of the response body.
export function observeEvent(stats: WireResponse, payload: unknown, api: string) {
  if (stats.format === 'json') return
  if (api === 'openai-completions') return observeCompletion(stats, payload)
  const event = record(payload)
  if (!event) return
  if (api === 'anthropic-messages') {
    const part = record(event.delta ?? event.content_block)
    if (part?.type === 'text_delta' || part?.type === 'text') observeText(stats, part.text, false)
    if (part?.type === 'thinking_delta' || part?.type === 'thinking') observeText(stats, part.thinking, true)
  } else if (api === 'google-generative-ai') {
    const candidate = Array.isArray(event.candidates) ? record(event.candidates[0]) : undefined
    const parts = record(candidate?.content)?.parts
    if (Array.isArray(parts))
      for (const part of parts) {
        const item = record(part)
        observeText(stats, item?.text, item?.thought === true)
      }
  } else if (event.type === 'response.output_text.delta') observeText(stats, event.delta, false)
  else if (event.type === 'response.reasoning_summary_text.delta' || event.type === 'response.reasoning_text.delta')
    observeText(stats, event.delta, true)
}
