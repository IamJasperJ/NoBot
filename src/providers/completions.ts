import { z } from 'zod'
import type { RequestFields } from '../../shared/endpoints.ts'
import { DomainError } from '../i18n/index.ts'
import type { CompletionSettings } from '../prompt/generation.ts'
import type { EndpointKey } from './endpoints.ts'
import type { ResolvedModel } from './models.ts'

export type Alternative = { text: string; truncated: boolean }
type CompletionWire = Pick<CompletionSettings, 'stream' | 'n' | 'reasoningEffort' | 'showThoughts' | 'logitBias'>

// One projection for the preview, connection test and every real model/tool request.
export function completionPayload(
  payload: Record<string, unknown>,
  fields?: RequestFields,
  options: CompletionWire = {},
) {
  const result: Record<string, unknown> = { ...payload }
  if (options.n && options.n > 1) result.n = options.n
  if (options.stream === false || (options.n ?? 1) > 1) {
    result.stream = false
    delete result.stream_options
  }
  if (options.reasoningEffort && options.reasoningEffort !== 'auto') result.reasoning_effort = options.reasoningEffort
  if (options.showThoughts !== undefined)
    result.include_reasoning = options.reasoningEffort !== 'none' && options.showThoughts
  if (options.logitBias && Object.keys(options.logitBias).length) result.logit_bias = options.logitBias
  Object.assign(result, fields?.body)
  for (const key of fields?.omit ?? []) delete result[key]
  return result
}

const responseSchema = z.looseObject({
  choices: z
    .array(
      z.looseObject({
        index: z.number().int().nonnegative().optional(),
        message: z.looseObject({
          content: z.string().max(80000).nullish(),
          tool_calls: z.array(z.looseObject({})).optional(),
        }),
        finish_reason: z
          .enum(['stop', 'length', 'tool_calls', 'function_call', 'content_filter', 'network_error'])
          .nullish(),
      }),
    )
    .min(1)
    .max(8),
})

// The Pi completion adapter consumes an event stream. A non-streaming response is one complete event,
// including tool calls and usage. Sibling choices never become part of Pi's active transcript.
async function asEvents(response: Response, count: number, alternatives?: Alternative[]) {
  const limit = 8 * 1024 * 1024
  if (!response.body || Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel()
    throw new DomainError('INVALID_COMPLETION')
  }
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.length
    if (size > limit) throw new DomainError('INVALID_COMPLETION')
    chunks.push(chunk)
  }
  let data: unknown
  try {
    data = JSON.parse(Buffer.concat(chunks, size).toString('utf8'))
  } catch {
    throw new DomainError('INVALID_COMPLETION')
  }
  const parsed = responseSchema.safeParse(data)
  if (!parsed.success) throw new DomainError('INVALID_COMPLETION')
  const { choices, ...rest } = parsed.data
  choices.sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
  const [first, ...others] = choices
  if (!first || choices.length > count || choices.some((c, i) => (c.index ?? 0) !== i))
    throw new DomainError('INVALID_COMPLETION')
  if (others.length && (!alternatives || first.message.tool_calls?.length)) throw new DomainError('INVALID_COMPLETION')
  const siblings = others.map((choice) => {
    if (
      !choice.message.content?.trim() ||
      choice.message.tool_calls?.length ||
      (choice.finish_reason != null && choice.finish_reason !== 'stop' && choice.finish_reason !== 'length')
    )
      throw new DomainError('INVALID_COMPLETION')
    return { text: choice.message.content, truncated: choice.finish_reason === 'length' }
  })
  alternatives?.push(...siblings)
  const delta = { ...first.message, tool_calls: first.message.tool_calls?.map((call, index) => ({ ...call, index })) }
  const chunk = {
    ...rest,
    object: 'chat.completion.chunk',
    choices: [{ index: 0, delta, finish_reason: first.finish_reason ?? 'stop' }],
  }
  return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
    status: response.status,
    headers: { 'content-type': 'text/event-stream' },
  })
}

interface CompletionTransport {
  connection?: EndpointKey & { authorize?: () => void; requestFields?: RequestFields }
  transport?: typeof fetch
  alternatives?: Alternative[]
  onInvalid?: (error: DomainError, status: number) => void
}

export function completionOptions(
  model: ResolvedModel,
  { connection, transport: send = fetch, alternatives, onInvalid }: CompletionTransport,
  wire: CompletionWire = {},
) {
  // Avoid decoding and serializing a request containing large images unless a wire override is needed.
  const fields = connection?.requestFields ?? model.requestFields
  const changed = Object.keys(completionPayload({}, fields, wire)).length > 0 || !!fields?.omit?.length
  const transport: typeof fetch = async (input, init) => {
    connection?.authorize?.()
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
    if (connection) {
      headers.delete('authorization')
      if (connection.apiKey) headers.set('authorization', `Bearer ${connection.apiKey}`)
      for (const [key, value] of Object.entries(connection.headers)) headers.set(key, value)
    }
    if (!changed) return send(input, { ...init, headers, redirect: 'error' })
    if (typeof init?.body !== 'string') throw new DomainError('INVALID_PROMPT_PAYLOAD')
    const payload = completionPayload(JSON.parse(init.body), fields, wire)
    const response = await send(input, { ...init, headers, redirect: 'error', body: JSON.stringify(payload) })
    if (!response.ok || payload.stream !== false) return response
    try {
      return await asEvents(response, wire.n ?? 1, alternatives)
    } catch (error) {
      // Pi wraps fetch failures before its response callback can observe the original status.
      if (error instanceof DomainError) onInvalid?.(error, response.status)
      throw error
    }
  }
  return { fetch: transport }
}
