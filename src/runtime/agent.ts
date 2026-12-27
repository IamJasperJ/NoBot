import { Agent } from '@earendil-works/pi-agent-core'
import { contentText } from '@earendil-works/pi-ai'
import { DomainError } from '../i18n/index.ts'
import type { GenerationPlan } from '../prompt/generation.ts'
import { type Alternative, completionOptions } from '../providers/completions.ts'
import type { EndpointKey } from '../providers/endpoints.ts'
import { modelRequest, models, redactKeys } from '../providers/models.ts'
import { usageLink } from '../providers/oauth.ts'
import { applyMessageNames, type PromptPolicy } from '../providers/prompt.ts'

// Each chat reuses one agent. Pi handles provider protocols and OAuth token refresh.
export function createChatAgent() {
  return new Agent({
    // Reserve the system message for Pi's tools. The selected preset supplies roleplay instructions.
    initialState: { messages: [{ role: 'system', content: '', timestamp: 0 }] },
    streamFn: (model, context, options) => models.streamSimple(model, context, options),
    identity: { client: 'nobot', attribution: null },
    toolExecution: 'sequential',
  })
}

export async function configureAgent(agent: Agent, modelName: string) {
  const { model, oauth, apiKey, connection } = await modelRequest(modelName)
  agent.state.model = model
  agent.getApiKey = () => apiKey
  return { oauth, connection }
}

export function configureGeneration(
  agent: Agent,
  plan: GenerationPlan,
  policy: PromptPolicy,
  connection?: EndpointKey,
) {
  const alternatives: Alternative[] = []
  agent.state.thinkingLevel = agent.state.model.reasoning ? plan.thinking : 'off'
  // NoBot already budgets compatible requests. Pi's simplified API would reserve another 4096 tokens.
  agent.streamFunction = (selected, context, options) => {
    const request = { ...options, ...plan.options }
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
          ...completionOptions(connection, selected, plan.completion, alternatives),
          maxTokens: plan.budget.output,
        })
      : models.streamSimple(selected, context, request)
  }
  return alternatives
}

// Provider text is for the requesting client only. Keep it out of exception messages and structured logs.
export class ModelRequestError extends DomainError {
  readonly #detail?: string

  constructor(detail?: string) {
    super('MODEL_REQUEST_FAILED')
    if (detail) this.#detail = redactKeys(detail).slice(0, 500)
  }

  get detail() {
    return this.#detail
  }
}

export function readReply(agent: Agent, oauth: boolean) {
  // Pi can resolve prompt() after a failure. Check the final message for the outcome.
  const reply = agent.state.messages.at(-1)
  if (reply?.role !== 'assistant') throw new DomainError('MISSING_ASSISTANT_MESSAGE')
  if (reply.stopReason === 'aborted') throw new DomainError('REQUEST_CANCELLED')
  if (reply.stopReason === 'error') {
    if (oauth && reply.errorMessage?.includes('OAuth refresh failed')) {
      throw new DomainError('OAUTH_REFRESH_FAILED')
    }
    if (oauth) throw new DomainError('OAUTH_REQUEST_FAILED', { url: usageLink })
    throw new ModelRequestError(reply.errorMessage)
  }
  if (!contentText(reply.content).trim()) throw new DomainError('EMPTY_MODEL_REPLY')
  return reply
}
