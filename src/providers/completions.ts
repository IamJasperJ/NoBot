import { z } from 'zod'
import type { ModelCompatibility, RequestAdjustment, RequestFields } from '../../shared/endpoints.ts'
import { DomainError } from '../i18n/index.ts'
import type { CompletionSettings } from '../prompt/generation.ts'
import { type Alternative, alternative, primaryStream } from './choices.ts'
import { applyControls, overridesOutput, record } from './compatibility.ts'
import type { EndpointKey } from './endpoints.ts'
import type { ResolvedModel } from './models.ts'
import { connectionFailure } from './network.ts'
import { describeRequest, newResponse, observeCompletion, type WireObserver } from './wire.ts'

export type { Alternative } from './choices.ts'

type CompletionWire = Pick<
  CompletionSettings,
  'stream' | 'n' | 'reasoningEffort' | 'reasoningMaxTokens' | 'showThoughts' | 'logitBias'
>

// One projection for the preview, connection test and every real model/tool request.
export function completionPayload(
  payload: Record<string, unknown>,
  fields?: RequestFields,
  options: CompletionWire = {},
  compatibility?: ModelCompatibility,
  changes?: RequestAdjustment[],
) {
  if (fields && overridesOutput(fields)) throw new DomainError('INVALID_CUSTOM_REQUEST')
  const result: Record<string, unknown> = { ...payload }
  if (options.n && options.n > 1) result.n = options.n
  if (options.stream === false) {
    result.stream = false
    delete result.stream_options
  }
  if (options.reasoningEffort && options.reasoningEffort !== 'auto') result.reasoning_effort = options.reasoningEffort
  if (options.showThoughts !== undefined)
    result.include_reasoning = options.reasoningEffort !== 'none' && options.showThoughts
  if (options.logitBias && Object.keys(options.logitBias).length) result.logit_bias = options.logitBias
  Object.assign(result, fields?.body)
  // Validate a nested effort against the same model policy as a preset effort.
  if (compatibility?.protocol === 'openrouter') {
    const custom = record(result.reasoning)
    if (
      custom?.max_tokens !== undefined &&
      (custom.effort !== undefined || fields?.body?.reasoning_effort !== undefined || custom.enabled === false)
    )
      throw new DomainError('INVALID_CUSTOM_REQUEST')
    if (compatibility.reasoningBudget && options.reasoningMaxTokens !== undefined) {
      result.reasoning = { max_tokens: options.reasoningMaxTokens, ...custom }
      delete result.reasoning_effort
    }
    if (custom && Object.hasOwn(custom, 'effort')) {
      const { effort, ...rest } = custom
      result.reasoning = rest
      result.reasoning_effort = effort
    }
  }
  for (const key of fields?.omit ?? []) delete result[key]
  if (!compatibility) return result
  applyControls(result, compatibility, changes)
  const { protocol, tokenField } = compatibility
  const other = tokenField === 'max_tokens' ? 'max_completion_tokens' : 'max_tokens'
  if (result[other] !== undefined) {
    result[tokenField] = result[other]
    delete result[other]
    changes?.push({ field: 'tokenField', from: other, to: tokenField })
  }
  if (protocol === 'openrouter') {
    const custom = record(result.reasoning)
    const limit = result[tokenField]
    if (custom?.max_tokens !== undefined) {
      if (typeof custom.max_tokens !== 'number' || !Number.isSafeInteger(custom.max_tokens) || custom.max_tokens < 1)
        throw new DomainError('INVALID_CUSTOM_REQUEST')
      if (typeof limit === 'number' && custom.max_tokens >= limit) throw new DomainError('REASONING_BUDGET_EXCEEDED')
    }
    const effort = result.reasoning_effort
    const reasoning = {
      ...(effort !== undefined && custom?.max_tokens === undefined && custom?.enabled !== false && { effort }),
      ...(typeof result.include_reasoning === 'boolean' && { exclude: !result.include_reasoning }),
      ...custom,
    }
    if (Object.keys(reasoning).length) result.reasoning = reasoning
    delete result.reasoning_effort
    delete result.include_reasoning
  } else if (protocol === 'deepseek') {
    const effort = result.reasoning_effort
    if (effort && fields?.body?.thinking === undefined)
      result.thinking = { type: effort === 'none' ? 'disabled' : 'enabled' }
    if (effort === 'none' || record(result.thinking)?.type === 'disabled') delete result.reasoning_effort
    delete result.include_reasoning
    if (Array.isArray(result.tools)) result.tools = result.tools.map(deepSeekTool)
    // Pi adds blank replay fields for old assistant messages. Only tool calls
    // need replay metadata; never synthesize reasoning for a prefix.
    if (Array.isArray(result.messages)) {
      for (const row of result.messages) {
        if (row.role !== 'assistant') continue
        if (row.tool_calls) row.reasoning_content ??= ''
        else if (row.reasoning_content === '') delete row.reasoning_content
      }
    }
  } else if (protocol === 'openai') {
    delete result.include_reasoning
  }
  for (const key of fields?.omit ?? []) delete result[key]
  return result
}

// Remove empty required arrays without mutating the tool schema held by the agent.
function deepSeekTool(tool: unknown) {
  const definition = record(record(tool)?.function)
  const params = record(definition?.parameters)
  if (!params || !Array.isArray(params.required) || params.required.length) return tool
  const { required, ...parameters } = params
  return { ...record(tool), function: { ...definition, parameters } }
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
async function asEvents(response: Response, count: number, alternatives?: Alternative[], observer?: WireObserver) {
  const stats = newResponse('json')
  observer?.receiving(stats)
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
  observeCompletion(stats, data)
  const parsed = responseSchema.safeParse(data)
  if (!parsed.success) throw new DomainError('INVALID_COMPLETION')
  const { choices, ...rest } = parsed.data
  choices.sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
  const [first, ...others] = choices
  if (!first || choices.length !== count || choices.some((c, i) => (c.index ?? 0) !== i))
    throw new DomainError('INVALID_COMPLETION')
  if (others.length && (!alternatives || first.message.tool_calls?.length)) throw new DomainError('INVALID_COMPLETION')
  const siblings = others.map((choice) => {
    if (choice.message.tool_calls?.length) throw new DomainError('INVALID_COMPLETION')
    return alternative(choice.message.content, choice.finish_reason)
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
  connection?: EndpointKey & { authorize?: () => void }
  transport?: typeof fetch
  alternatives?: Alternative[]
  observer?: WireObserver
  prefix?: boolean
  onProgress?: () => void
  onInvalid?: (error: DomainError, status?: number) => void
}

export function completionOptions(
  model: ResolvedModel,
  { connection, transport: send = fetch, alternatives, onInvalid, onProgress, observer, prefix }: CompletionTransport,
  wire: CompletionWire = {},
) {
  // Pi chooses its response parser from the payload's stream flag. Project a
  // buffered request only at the HTTP boundary, then bridge its response to SSE.
  const buffered = wire.stream === false
  const project = (payload: unknown) => {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload))
      throw new DomainError('INVALID_PROMPT_PAYLOAD')
    const params = completionPayload(payload as Record<string, unknown>, model.requestFields, wire, model.compatibility)
    if (prefix) {
      const last = Array.isArray(params.messages) ? record(params.messages.at(-1)) : undefined
      if (last?.role !== 'assistant' || last.tool_calls || (Array.isArray(params.tools) && params.tools.length))
        throw new DomainError('INVALID_PROMPT_PAYLOAD')
      last.prefix = true
    }
    observer?.sent(describeRequest(model, params))
    return params
  }
  const transport: typeof fetch = async (input, init) => {
    connection?.authorize?.()
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
    if (connection) {
      headers.delete('authorization')
      if (connection.apiKey) headers.set('authorization', `Bearer ${connection.apiKey}`)
      for (const [key, value] of Object.entries(connection.headers)) headers.set(key, value)
    }
    let body = init?.body
    if (buffered) {
      if (typeof body !== 'string') throw new DomainError('INVALID_PROMPT_PAYLOAD')
      body = JSON.stringify(project(JSON.parse(body)))
    }
    let response: Response | undefined
    try {
      response = await send(input, { ...init, body, headers, redirect: 'error' })
      if (!response.ok) return response
      const json = /application\/(?:[\w.-]+\+)?json\b/i.test(response.headers.get('content-type') ?? '')
      if (!buffered && !json) {
        observer?.receiving(newResponse('sse'))
        if (!wire.n || wire.n === 1) return response
        if (!alternatives) throw new DomainError('INVALID_COMPLETION')
        return primaryStream(response, { count: wire.n, alternatives, progress: onProgress, invalid: onInvalid })
      }
      return await asEvents(response, wire.n ?? 1, alternatives, observer)
    } catch (error) {
      // Pi wraps fetch failures before its response callback can observe the original status.
      const failure = connectionFailure(error)
      if (failure && !init?.signal?.aborted) onInvalid?.(failure, response?.status)
      throw error
    }
  }
  return { fetch: transport, onPayload: buffered ? undefined : project }
}
