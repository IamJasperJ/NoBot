import { Agent, type StreamFn } from '@earendil-works/pi-agent-core'
import { type AssistantMessage, contentText } from '@earendil-works/pi-ai'
import { maxGenerationTimeout } from '../../shared/endpoints.ts'
import { DomainError } from '../i18n/index.ts'
import type { GenerationPlan } from '../prompt/generation.ts'
import { record, usesCompletionControls } from '../providers/compatibility.ts'
import { type Alternative, completionOptions } from '../providers/completions.ts'
import type { ModelCatalog } from '../providers/models.ts'
import { usageLink } from '../providers/oauth.ts'
import { applyMessageNames, type PromptPolicy } from '../providers/prompt.ts'
import { describeRequest } from '../providers/wire.ts'
import type { GenerationDeadline } from './deadline.ts'
import { type GenerationTrace, requestRejection } from './diagnostics.ts'

// Each chat reuses one agent. Pi handles provider protocols and OAuth token refresh.
export function createChatAgent({ models }: ModelCatalog) {
  return new Agent({
    // Reserve the system message for Pi's tools. The selected preset supplies roleplay instructions.
    initialState: { messages: [{ role: 'system', content: '', timestamp: 0 }] },
    streamFn: (model, context, options) => models.streamSimple(model, context, options),
    identity: { client: 'nobot', attribution: null },
    toolExecution: 'sequential',
  })
}

export async function connectModel(modelName: string, catalog: ModelCatalog) {
  return { ...(await catalog.modelRequest(modelName)), models: catalog.models }
}

// Probes consume exactly one stream. Only a conversation agent may execute tools.
export function generationStream(
  plan: GenerationPlan,
  policy: PromptPolicy,
  { connection, transport, models, model }: Awaited<ReturnType<typeof connectModel>>,
  trace: GenerationTrace,
  onInvalid: (error: DomainError, status?: number) => void,
  deadline?: GenerationDeadline,
) {
  const alternatives: Alternative[] = []
  // NoBot already budgets compatible requests. Pi's simplified API would reserve another 4096 tokens.
  const stream: StreamFn = (selected, context, options) => {
    trace.dispatch()
    deadline?.request(plan.stream)
    const request = { ...options, ...plan.options, maxRetries: 0, ...(transport && { fetch: transport }) }
    if (plan.thinkingCeiling) selected = { ...selected, maxTokens: plan.thinkingCeiling }
    if (policy.structured)
      selected = { ...selected, compat: { ...selected.compat, supportsMidConvoSystemMessages: true } }
    const last = context.messages.at(-1)
    const prefix = !!(last && 'prefix' in last && last.prefix && model.compatibility?.protocol === 'deepseek')
    // Only the official service needs the beta path. A custom gateway owns its complete path.
    if (prefix && /^https:\/\/api\.deepseek\.com(?:\/v1)?\/?$/.test(selected.baseUrl))
      selected = { ...selected, baseUrl: 'https://api.deepseek.com/beta' }
    const adapter = usesCompletionControls(model)
      ? completionOptions(
          model,
          { connection, alternatives, onInvalid, onProgress: deadline?.progress, transport, prefix, observer: trace },
          plan.completion,
        )
      : undefined
    request.onProviderStreamEvent = (data, provider) => {
      trace.event(data, provider.api)
      return options?.onProviderStreamEvent?.(data, provider)
    }
    request.onPayload = async (payload, model) => {
      if (policy.structured) applyMessageNames(payload, context.messages)
      const native = adapter ? undefined : record(payload)
      const prepared = native ? plan.stops.native(native) : payload
      const result = (await options?.onPayload?.(prepared, model)) ?? prepared
      if (!adapter) trace.sent(describeRequest(model, record(result) ?? {}, context.messages.at(-1)))
      return adapter?.onPayload?.(result) ?? result
    }
    // Let the request deadline abort long waits before the SDK's independent default timeout.
    if (adapter && model.timeouts) request.timeoutMs = maxGenerationTimeout * 1000
    return adapter
      ? models.stream(selected, context, { ...request, fetch: adapter.fetch, maxTokens: plan.budget.output })
      : models.streamSimple(selected, context, request)
  }
  return { stream, alternatives }
}

export function readReply(reply: AssistantMessage, oauth: boolean, trace: GenerationTrace) {
  const { providerStatus: status, received } = trace.snapshot()
  // Pi can resolve prompt() after a failure. Check the final message for the outcome.
  if (reply.stopReason === 'aborted') throw new DomainError('REQUEST_CANCELLED')
  if (reply.stopReason === 'error') {
    if (reply.rawStopReason === 'content_filter') throw new DomainError('MODEL_CONTENT_FILTERED')
    if (reply.rawStopReason === 'network_error') throw new DomainError('MODEL_STREAM_INTERRUPTED')
    if (received?.invalidEvents) throw new DomainError('INVALID_COMPLETION')
    if (received?.format === 'sse' && received.visible && !received.finish)
      throw new DomainError('MODEL_STREAM_INTERRUPTED')
    if (oauth && reply.errorMessage?.includes('OAuth refresh failed')) {
      throw new DomainError('OAUTH_REFRESH_FAILED')
    }
    const rejection = requestRejection(status, reply.errorMessage)
    if (rejection) throw rejection
    if (oauth) throw new DomainError('OAUTH_REQUEST_FAILED', { url: usageLink })
    throw new DomainError('MODEL_REQUEST_FAILED')
  }
  const text = contentText(reply.content)
  if (!text.trim()) {
    if (reply.stopReason === 'length') throw new DomainError('MODEL_OUTPUT_LIMIT')
    if (received?.visible) throw new DomainError('MODEL_TEXT_UNREADABLE')
    if (received?.invalidEvents) throw new DomainError('INVALID_COMPLETION')
    if (
      received?.thinkingDeltas ||
      reply.usage.reasoning ||
      reply.content.some((block) => block.type === 'thinking' && block.thinking.trim())
    )
      throw new DomainError('REASONING_ONLY_REPLY')
    throw new DomainError('EMPTY_MODEL_REPLY')
  }
  return { reply, text }
}
