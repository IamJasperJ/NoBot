import {
  clampThinkingLevel,
  getSupportedThinkingLevels,
  type ModelThinkingLevel,
  type SimpleStreamOptions,
} from '@earendil-works/pi-ai'
import { z } from 'zod'
import { effortLevels, type RequestAdjustment } from '../../shared/endpoints.ts'
import { generationKeys } from '../../shared/prompt-exchange.ts'
import { maxStopSequences, stopSequences } from '../../shared/stops.ts'
import { DomainError } from '../i18n/index.ts'
import {
  acceptsReasoningBudget,
  applyControls,
  modelCompatibility,
  usesCompletionControls,
} from '../providers/compatibility.ts'
import type { ResolvedModel } from '../providers/models.ts'
import { stopPlan, supportsStops } from '../providers/stops.ts'
import type { Preferences } from '../storage/preferences.ts'
import { limits } from './budget.ts'
import { completionCounter } from './encoding.ts'
import { type TokenCounter, TokenMeter } from './token-counter.ts'
import { finish } from './work.ts'

const probability = z.number().min(0).max(1)
const penalty = z.number().min(-2).max(2)

// Keep the provider request schema closed. A preset cannot supply credentials, headers, tools or messages.
export const generationSchema = z
  .strictObject({
    contextWindow: z.number().int().min(256).max(10_000_000),
    maxTokens: z.number().int().min(1).max(1_000_000),
    temperature: z.number().min(0).max(2),
    topP: probability,
    frequencyPenalty: penalty,
    presencePenalty: penalty,
    stop: stopSequences,
    seed: z.number().int().nonnegative().max(2147483647),
    topK: z.number().int().min(0).max(100000),
    topA: probability,
    minP: probability,
    repetitionPenalty: z.number().min(0).max(10),
  })
  .partial()
  .refine((s) => !s.maxTokens || !s.contextWindow || s.maxTokens < s.contextWindow)

export const completionSchema = z
  .strictObject({
    processing: z.enum([
      '',
      'claude',
      'merge',
      'merge_tools',
      'semi',
      'semi_tools',
      'strict',
      'strict_tools',
      'single',
    ]),
    stream: z.boolean(),
    n: z.number().int().min(1).max(8),
    reasoningEffort: z.enum(['auto', ...effortLevels]),
    reasoningMaxTokens: z.number().int().min(1).max(999_999),
    showThoughts: z.boolean(),
    allowUserName: z.boolean(),
    allowActorName: z.boolean(),
    disableGroupTrimming: z.boolean(),
    expandStops: z.boolean(),
    biasName: z.string().max(160),
    biasTerms: z.array(z.object({ text: z.string().min(1).max(512), value: z.number().min(-100).max(100) })).max(256),
    logitBias: z.record(z.string().regex(/^\d+$/), z.number().min(-100).max(100)),
    prefillScope: z.enum(['anthropic', 'all']),
    prefill: z.string().max(40000),
    impersonationPrefill: z.string().max(40000),
    continuePrefill: z.boolean(),
    continuePostfix: z.string().max(1024),
  })
  .partial()
  .refine((c) => !c.reasoningMaxTokens || !c.reasoningEffort || c.reasoningEffort === 'auto')
export type CompletionSettings = z.infer<typeof completionSchema>
export type GenerationSettings = z.infer<typeof generationSchema>

const samplingFields = {
  topP: 'top_p',
  frequencyPenalty: 'frequency_penalty',
  presencePenalty: 'presence_penalty',
  stop: 'stop',
  seed: 'seed',
  topK: 'top_k',
  topA: 'top_a',
  minP: 'min_p',
  repetitionPenalty: 'repetition_penalty',
} as const

export function importGeneration(source: unknown) {
  const raw = z.record(z.string(), z.unknown()).parse(source)
  const values: Record<string, unknown> = {}
  for (const [field, key] of Object.entries(generationKeys)) {
    const value = raw[key]
    if (value == null || (field === 'seed' && value === -1)) continue
    if (field === 'stop' && Array.isArray(value)) {
      const stops = value.filter((v) => v !== '' && v != null)
      if (stops.length > maxStopSequences) throw new DomainError('STOP_SEQUENCE_LIMIT', { limit: maxStopSequences })
      values[field] = stops
    } else values[field] = value
  }
  return generationSchema.parse(values)
}

type SamplingMode = 'standard' | 'extended'
const extendedFields = new Set<keyof typeof samplingFields>(['topK', 'topA', 'minP', 'repetitionPenalty'])

function accepts(model: ResolvedModel, field: keyof typeof samplingFields, mode: SamplingMode) {
  if (field === 'stop') return supportsStops(model)
  if (model.api === 'openai-responses' || model.api === 'azure-openai-responses')
    return field === 'topP' && !model.reasoning
  if (model.api !== 'openai-completions') return false
  if (model.provider === 'compatible') return mode === 'extended' || !extendedFields.has(field)
  return field === 'topP' || field === 'frequencyPenalty' || field === 'presencePenalty'
}

// Pi maps native levels. Compatible endpoints apply their own declared levels to the final payload.
function nativeThinking(
  model: ResolvedModel,
  effort: CompletionSettings['reasoningEffort'],
  unsupported: string[],
  adjustments: RequestAdjustment[],
): ModelThinkingLevel {
  if (model.provider === 'compatible' || !effort || effort === 'auto') return 'off'
  const requested = effort === 'none' ? 'off' : effort === 'min' ? 'minimal' : effort
  const level = clampThinkingLevel(model, requested)
  if (level !== requested) {
    unsupported.push('reasoningEffort')
    adjustments.push({ field: 'reasoning_effort', from: effort, to: level === 'off' ? 'none' : level })
  }
  return level
}

export function generationCapabilities(model: ResolvedModel) {
  const optional = (Object.keys(samplingFields) as (keyof typeof samplingFields)[]).filter((key) =>
    accepts(model, key, 'extended'),
  )
  const compatibility = model.compatibility ?? modelCompatibility(model.id)
  const samplers =
    compatibility.sampling === 'omit' ? optional.filter((k) => k === 'stop') : ['temperature', ...optional]
  return {
    supported: ['contextWindow', 'maxTokens', ...samplers],
    compatibility,
    supportsBuffered: usesCompletionControls(model),
    supportsReasoningBudget: acceptsReasoningBudget(model),
    supportsReasoningSummary:
      (compatibility.protocol === 'compatible' || compatibility.protocol === 'openrouter') &&
      compatibility.efforts?.length !== 0,
    input: model.provider === 'compatible' ? compatibility.input : model.input.includes('image') ? 'image' : 'text',
    outputCaps: model.outputCaps,
    ...(model.capacityInfo && {
      automatic: modelCompatibility(model.id, { reported: model.capacityInfo.reported }, model.connectionProtocol),
    }),
    extendedSampling: compatibility.sampling !== 'omit' && optional.some((key) => extendedFields.has(key)),
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
    // Unknown compatible routes pass preset controls through. An empty level set explicitly disables them.
    reasoning: model.provider === 'compatible' && !model.reasoning && !compatibility.efforts ? null : model.reasoning,
    reasoningLevels:
      model.provider === 'compatible'
        ? compatibility.efforts
        : getSupportedThinkingLevels(model).map((level) => (level === 'off' ? 'none' : level)),
    windowSource: model.windowSource,
    outputSource: model.outputSource,
    encoding: model.encoding,
    info: model.capacityInfo,
  }
}

// Resolve the preset once so the preview, context budget and every tool round use the same settings.
export function planGeneration(...args: Parameters<typeof generationSteps>) {
  return finish(generationSteps(...args))
}

export function* generationSteps(
  model: ResolvedModel,
  preferences: Pick<Preferences, 'temperature' | 'maxTokens'>,
  settings: GenerationSettings = {},
  counter?: TokenCounter,
  mode: SamplingMode = 'standard',
  structured = false,
  completion: CompletionSettings = {},
) {
  const output = settings.maxTokens ?? preferences.maxTokens
  if (completion.prefillScope === 'anthropic' && model.api !== 'anthropic-messages')
    completion = { ...completion, prefill: undefined, impersonationPrefill: undefined }
  const unsupported: string[] = []
  const adjustments: RequestAdjustment[] = []
  const chatCompletions = usesCompletionControls(model)
  if (model.compatibility?.singleChoice && (completion.n ?? 1) > 1) {
    adjustments.push({ field: 'n', from: completion.n!, to: null })
    completion = { ...completion, n: undefined }
  }
  const stream = !chatCompletions || completion.stream !== false
  const budget = limits(
    model,
    output,
    settings.contextWindow,
    structured,
    settings.maxTokens === undefined ? 'preferences' : 'preset',
    stream,
  )
  if (budget.available <= 0) throw new DomainError('INVALID_GENERATION_BUDGET')
  if (completion.reasoningMaxTokens !== undefined) {
    if (!acceptsReasoningBudget(model)) {
      unsupported.push('reasoningMaxTokens')
      completion = { ...completion, reasoningMaxTokens: undefined }
    } else if (completion.reasoningMaxTokens >= budget.output) throw new DomainError('REASONING_BUDGET_EXCEEDED')
  }
  const options: Pick<SimpleStreamOptions, 'temperature' | 'maxTokens' | 'samplingParams'> = {}
  const stops = stopPlan(model, options)
  stops.replace(settings.stop ?? [])
  const temperature = settings.temperature ?? preferences.temperature
  if (temperature != null) options.temperature = temperature
  if (output != null || settings.contextWindow != null) options.maxTokens = budget.output
  if (output != null && budget.output !== output)
    adjustments.push({ field: 'maxTokens', from: output, to: budget.output })
  const thinking = nativeThinking(model, completion.reasoningEffort, unsupported, adjustments)
  // Pi's budget-based Anthropic adapter adds reasoning to the requested length.
  // The preset reserves a single ceiling for reasoning and visible text together.
  const budgetedThinking =
    model.api === 'anthropic-messages' &&
    thinking !== 'off' &&
    !(model.compat && 'forceAdaptiveThinking' in model.compat && model.compat.forceAdaptiveThinking)
  if (budgetedThinking && budget.output < 2048) throw new DomainError('MODEL_THINKING_BUDGET')
  for (const field of Object.keys(samplingFields) as (keyof typeof samplingFields)[]) {
    const value = settings[field]
    if (value === undefined || (Array.isArray(value) && !value.length)) continue
    if (!accepts(model, field, mode)) {
      unsupported.push(field)
      continue
    }
    if (field === 'stop') continue
    options.samplingParams ??= {}
    options.samplingParams[samplingFields[field]] = value
  }
  // Native adapters take controls directly. Compatible endpoints apply the
  // same constraints after merging the connection's explicit request fields.
  if (!chatCompletions && model.compatibility) {
    const { temperature, samplingParams } = options
    const controls = applyControls({ ...samplingParams, temperature }, model.compatibility, adjustments)
    if (typeof controls.temperature === 'number') options.temperature = controls.temperature
    else delete options.temperature
    if (samplingParams)
      for (const k of Object.keys(samplingParams)) if (!Object.hasOwn(controls, k)) delete samplingParams[k]
  }
  const createMeter = () =>
    counter
      ? new TokenMeter(counter, structured)
      : structured
        ? new TokenMeter(completionCounter(model.id, model.encoding), true)
        : undefined
  if (model.provider === 'compatible' && completion.biasTerms?.length) {
    const encoder = completionCounter(model.id, model.encoding)
    const bias: Record<string, number> = {}
    for (const term of completion.biasTerms) {
      const ids = yield* encoder.ids(term.text)
      for (const id of ids) bias[String(id)] = term.value
    }
    completion = { ...completion, logitBias: { ...bias, ...completion.logitBias } }
  }
  if (model.provider !== 'compatible') {
    if (chatCompletions) {
      completion = {
        ...completion,
        reasoningEffort: thinking === 'off' ? 'none' : thinking,
        logitBias: undefined,
        n: undefined,
      }
    }
    for (const k of ['stream', 'n', 'showThoughts', 'logitBias', 'biasTerms'] as const)
      if (completion[k] !== undefined && !(chatCompletions && k === 'stream')) unsupported.push(k)
  }
  return {
    budget,
    stream,
    options,
    stops,
    unsupported,
    adjustments,
    completion: { ...completion },
    thinking,
    thinkingCeiling: budgetedThinking ? budget.output : undefined,
    createMeter,
  }
}

export type GenerationPlan = ReturnType<typeof planGeneration>
