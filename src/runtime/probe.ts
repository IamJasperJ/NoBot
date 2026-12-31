import { normalizeContext, type SystemMessage } from '@earendil-works/pi-ai'
import type { GenerationDiagnostic } from '../../shared/generation.ts'
import type { ChatStore } from '../chats/store.ts'
import { DomainError, type Translator } from '../i18n/index.ts'
import { type Block, planPrompts } from '../prompt/blocks.ts'
import { generationSteps } from '../prompt/generation.ts'
import { layoutSteps } from '../prompt/layout.ts'
import type { Preset } from '../prompt/preset.ts'
import { type Result, runSteps } from '../prompt/work.ts'
import { record } from '../providers/compatibility.ts'
import type { ResolvedModel } from '../providers/models.ts'
import { prepareRequest, promptPolicy } from '../providers/prompt.ts'
import { outputLimit } from '../providers/wire.ts'
import { worldRules } from '../worlds/world.ts'
import { connectModel, generationStream, readReply } from './agent.ts'
import { GenerationDeadline } from './deadline.ts'
import { failureMessage, GenerationTrace } from './diagnostics.ts'
import { checkModelReply } from './model-output.ts'

type Probe =
  | { model: string; mode: 'connect' }
  | {
      model: string
      mode: 'check' | 'generate'
      worldId: number
      chatId?: number
    }

// A connection probe must exercise the saved route and credentials, but never inherit
// a generation-only reasoning policy. The same projection feeds both preview and transport.
function connectionProbe(model: ResolvedModel, omitted: string[]): ResolvedModel {
  const fields = model.requestFields
  if (model.compatibility?.protocol !== 'openrouter' || !fields?.body) return model
  const body = { ...fields.body }
  for (const field of ['reasoning', 'reasoning_effort', 'include_reasoning']) {
    if (!Object.hasOwn(body, field)) continue
    delete body[field]
    omitted.push(field)
  }
  return { ...model, requestFields: { ...fields, body } }
}

const verificationLimit = 512

// Preserve the preset's ordered trailing roles without expanding or sending its text.
// There is no character, group, world info, script, tool or conversation in a probe.
function sampleBlocks(preset: Preset, prefill?: string) {
  const blocks: Block[] = []
  let after = false
  function add(role: Block['role'], placement: Block['placement'], order: number) {
    blocks.push({
      id: 'probe',
      source: 'probe',
      text: role === 'assistant' ? 'O' : 'Respond with OK.',
      role,
      placement,
      order,
      priority: 100,
      required: true,
    })
  }
  for (const [id, p] of planPrompts(preset, 'ask').enabled) {
    if (id === 'chatHistory') after = true
    else if (p.content.trim() && !['groupNudge', 'continueNudge', 'follow'].includes(id) && (after || p.depth === 0))
      add(p.role, p.depth ?? 'after', p.order)
  }
  if (prefill?.trim()) add('assistant', 'after', 0)
  return blocks
}

function* sample(store: ChatStore, model: ResolvedModel, input: Probe) {
  const short = input.mode === 'connect'
  const shared = !short && !worldRules(input.worldId).isDefault
  let selection = 'tavern'
  if (!short) {
    store.worlds.get(input.worldId)
    const cursor = input.chatId && store.cursor(input.chatId, input.worldId)
    selection = (cursor && store.options(cursor).promptPreset) || store.prompts.worldPreset(input.worldId)
  }
  const { preset, revision } = store.prompts.forPrompt(selection)
  const settings = short ? { maxTokens: Math.min(model.maxTokens, 128) } : preset.generation
  const preferences = short ? { temperature: null, maxTokens: null } : store.preferences.read()
  const policy = promptPolicy(model, shared, preset)
  const plan = yield* generationSteps(
    model,
    preferences,
    settings,
    undefined,
    preset.samplingMode ?? (shared ? 'extended' : 'standard'),
    policy.structured,
    short ? {} : preset.completion,
  )
  // Keep the diagnostic request small and single-choice, even for very large presets.
  if (input.mode === 'generate') {
    if (plan.budget.output > verificationLimit) {
      const configured =
        model.compatibility?.protocol === 'openrouter' && !model.requestFields?.omit?.includes('reasoning')
          ? record(model.requestFields?.body?.reasoning)?.max_tokens
          : undefined
      const reasoning = plan.completion.reasoningMaxTokens ?? configured
      if (typeof reasoning === 'number' && reasoning >= verificationLimit)
        throw new DomainError('PROBE_OUTPUT_LIMIT', { limit: verificationLimit })
      plan.adjustments.push({ field: 'probeLimit', from: plan.budget.output, to: verificationLimit })
      plan.budget.output = verificationLimit
    }
    plan.options.maxTokens = plan.budget.output
    if ((plan.completion.n ?? 1) > 1) {
      plan.adjustments.push({ field: 'n', from: plan.completion.n!, to: 1 })
      plan.completion.n = 1
    }
    if (plan.stops.local.length) plan.stops.replace(['<end-of-test>'])
  }
  const system: SystemMessage = { role: 'system', content: '', timestamp: 0 }
  const request = prepareRequest(model, plan, system, policy, { user: 'User', assistant: 'Assistant', members: [] })
  const history = [{ role: 'user' as const, content: 'Respond with OK.', timestamp: 0 }]
  const pack = yield* layoutSteps(
    system,
    history,
    short ? [] : sampleBlocks(preset, plan.completion.prefill),
    plan.budget,
    undefined,
    request.policy,
  )
  const packed = yield* pack([])
  const result = {
    mode: input.mode,
    ...(!short && { preset: preset.name, revision }),
    output: plan.budget.output,
    unsupported: plan.unsupported,
    ...request.describe(packed),
  }
  return { plan, policy: request.policy, messages: packed.messages, result }
}

export async function probeModel(
  store: ChatStore,
  input: Probe,
  signal: AbortSignal,
  t: Translator,
): Promise<ProbeResult> {
  const connection = input.mode === 'check' ? undefined : await connectModel(input.model, store.catalog)
  const omitted: string[] = []
  const auth =
    connection && input.mode === 'connect'
      ? { ...connection, model: connectionProbe(connection.model, omitted) }
      : connection
  const model = auth?.model ?? store.catalog.resolveModel(input.model)
  const { plan, policy, messages, result } = await runSteps(sample(store, model, input), signal)
  if (!auth) return { ...result, ok: true }
  for (const field of omitted) result.adjustments.push({ field, from: true, to: null })
  const trace = new GenerationTrace()
  trace.request(1)
  const start = performance.now()
  const cancel = new AbortController()
  const timeout = input.mode === 'connect' ? AbortSignal.timeout(20000) : cancel.signal
  const deadline =
    input.mode === 'generate'
      ? new GenerationDeadline(model.timeouts, (details) => {
          trace.timeout(details)
          cancel.abort()
        })
      : undefined
  let invalid: DomainError | undefined
  const { stream } = generationStream(
    plan,
    policy,
    auth,
    trace,
    (error, status) => {
      trace.response(status)
      invalid = error
    },
    deadline,
  )
  try {
    const events = await stream(model, normalizeContext({ messages }), {
      apiKey: auth.apiKey,
      signal: AbortSignal.any([timeout, signal]),
      reasoning: plan.thinking === 'off' ? undefined : plan.thinking,
      onPayload(payload) {
        // Some native adapters add an independent thinking budget or omit the
        // requested maximum. Never send a probe whose cost bound cannot be enforced.
        const limit = outputLimit(record(payload) ?? {})
        if (!limit || limit > plan.budget.output) {
          invalid = new DomainError('PROBE_OUTPUT_LIMIT', { limit: plan.budget.output })
          throw invalid
        }
      },
      onResponse: ({ status }) => trace.response(status),
    })
    for await (const event of events) {
      deadline?.observe(event)
      trace.delta(event.type)
    }
    const reply = await events.result()
    trace.received(reply)
    if (invalid) throw invalid
    checkModelReply(reply)
    readReply(reply, auth.oauth, trace)
    return { ...result, ok: true, ...trace.snapshot() }
  } catch (err) {
    const error = timeout.aborted
      ? new DomainError(deadline ? 'GENERATION_TIMEOUT' : 'PROVIDER_CONNECTION_FAILED')
      : err instanceof DomainError
        ? err
        : new DomainError('MODEL_REQUEST_FAILED')
    const details = { ...trace.snapshot(), code: error.code, elapsedMs: Math.round(performance.now() - start) }
    return { ...result, ok: false, ...details, error: failureMessage(error, details, t, store.catalog.redactKeys) }
  } finally {
    deadline?.close()
  }
}
export type ProbeResult = Result<ReturnType<typeof sample>>['result'] &
  Partial<GenerationDiagnostic> & {
    ok: boolean
    error?: string
  }
