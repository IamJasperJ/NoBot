import { Agent } from '@earendil-works/pi-agent-core'
import { contentText } from '@earendil-works/pi-ai'
import { DomainError } from '../i18n/index.ts'
import type { GenerationPlan } from '../prompt/generation.ts'
import { type Alternative, completionOptions } from '../providers/completions.ts'
import type { ModelCatalog } from '../providers/models.ts'
import { usageLink } from '../providers/oauth.ts'
import { applyMessageNames, type PromptPolicy } from '../providers/prompt.ts'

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

export async function configureAgent(agent: Agent, modelName: string, catalog: ModelCatalog) {
  const { model, oauth, apiKey, connection, transport } = await catalog.modelRequest(modelName)
  agent.state.model = model
  agent.getApiKey = () => apiKey
  return { oauth, connection, transport, models: catalog.models }
}

export function configureGeneration(
  agent: Agent,
  plan: GenerationPlan,
  policy: PromptPolicy,
  { connection, transport, models }: Awaited<ReturnType<typeof configureAgent>>,
  onInvalid: (error: DomainError, status: number) => void,
) {
  const alternatives: Alternative[] = []
  agent.state.thinkingLevel = agent.state.model.reasoning ? plan.thinking : 'off'
  // NoBot already budgets compatible requests. Pi's simplified API would reserve another 4096 tokens.
  agent.streamFunction = (selected, context, options) => {
    const request = { ...options, ...plan.options, maxRetries: 0, ...(transport && { fetch: transport }) }
    if (policy.structured) {
      selected = { ...selected, compat: { ...selected.compat, supportsMidConvoSystemMessages: true } }
      request.onPayload = (payload, model) => {
        applyMessageNames(payload, context.messages)
        return options?.onPayload?.(payload, model)
      }
    }
    return selected.provider === 'compatible'
      ? models.stream(selected, context, {
          ...request,
          ...completionOptions(selected, { connection, alternatives, onInvalid, transport }, plan.completion),
          maxTokens: plan.budget.output,
        })
      : models.streamSimple(selected, context, request)
  }
  return alternatives
}

export function readReply(agent: Agent, oauth: boolean) {
  // Pi can resolve prompt() after a failure. Check the final message for the outcome.
  const reply = agent.state.messages.at(-1)
  if (reply?.role !== 'assistant') throw new DomainError('MISSING_ASSISTANT_MESSAGE')
  if (reply.stopReason === 'aborted') throw new DomainError('REQUEST_CANCELLED')
  if (reply.stopReason === 'error') {
    if (reply.rawStopReason === 'content_filter') throw new DomainError('MODEL_CONTENT_FILTERED')
    if (reply.rawStopReason === 'network_error') throw new DomainError('MODEL_STREAM_INTERRUPTED')
    if (oauth && reply.errorMessage?.includes('OAuth refresh failed')) {
      throw new DomainError('OAUTH_REFRESH_FAILED')
    }
    if (oauth) throw new DomainError('OAUTH_REQUEST_FAILED', { url: usageLink })
    throw new DomainError('MODEL_REQUEST_FAILED')
  }
  const text = contentText(reply.content)
  if (!text.trim()) {
    if (reply.stopReason === 'length') throw new DomainError('MODEL_OUTPUT_LIMIT')
    if (reply.usage.reasoning || reply.content.some((block) => block.type === 'thinking' && block.thinking.trim()))
      throw new DomainError('REASONING_ONLY_REPLY')
    throw new DomainError('EMPTY_MODEL_REPLY')
  }
  return { reply, text }
}
