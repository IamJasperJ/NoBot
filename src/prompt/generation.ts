import {
  type Api,
  clampThinkingLevel,
  getSupportedThinkingLevels,
  type Model,
  type ModelThinkingLevel,
  type SimpleStreamOptions,
} from '@earendil-works/pi-ai'
import { z } from 'zod'
import { generationKeys } from '../../shared/prompt-exchange.ts'
import { DomainError } from '../i18n/index.ts'
import type { ResolvedModel } from '../providers/models.ts'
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
    stop: z.array(z.string().min(1).max(512)).max(4),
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
    reasoningEffort: z.enum(['auto', 'none', 'min', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']),
    showThoughts: z.boolean(),
    biasName: z.string().max(160),
    biasTerms: z.array(z.object({ text: z.string().min(1).max(512), value: z.number().min(-100).max(100) })).max(256),
    logitBias: z.record(z.string().regex(/^\d+$/), z.number().min(-100).max(100)),
    prefill: z.string().max(40000),
    impersonationPrefill: z.string().max(40000),
    continuePrefill: z.boolean(),
    continuePostfix: z.string().max(1024),
  })
  .partial()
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
    values[field] = value
  }
  return generationSchema.parse(values)
}

type SamplingMode = 'standard' | 'extended'
const extendedFields = new Set<keyof typeof samplingFields>(['topK', 'topA', 'minP', 'repetitionPenalty'])

function accepts(model: Model<Api>, field: keyof typeof samplingFields, mode: SamplingMode) {
  if (model.api === 'openai-responses' || model.api === 'azure-openai-responses')
    return field === 'topP' && !model.reasoning
  if (model.api !== 'openai-completions') return false
  if (model.provider === 'compatible') return mode === 'extended' || !extendedFields.has(field)
  return field === 'topP' || field === 'frequencyPenalty' || field === 'presencePenalty' || field === 'stop'
}

// Pi maps native levels to each provider. Compatible endpoints receive the preset's
// wire value directly, including an explicit 'none' when reasoning is turned off.
function nativeThinking(
  model: ResolvedModel,
  effort: CompletionSettings['reasoningEffort'],
  unsupported: string[],
): ModelThinkingLevel {
  if (model.provider === 'compatible' || !effort || effort === 'auto') return 'off'
  const requested = effort === 'none' ? 'off' : effort === 'min' ? 'minimal' : effort
  const level = clampThinkingLevel(model, requested)
  if (level !== requested) unsupported.push('reasoningEffort')
  return level
}

export function generationCapabilities(model: ResolvedModel) {
  const optional = (Object.keys(samplingFields) as (keyof typeof samplingFields)[]).filter((key) =>
    accepts(model, key, 'extended'),
  )
  return {
    supported: ['contextWindow', 'maxTokens', 'temperature', ...optional],
    extendedSampling: optional.some((key) => extendedFields.has(key)),
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
    reasoning: model.reasoning,
    reasoningLevels:
      model.provider === 'compatible'
        ? undefined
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
  const budget = limits(
    model,
    output,
    settings.contextWindow,
    structured,
    settings.maxTokens === undefined ? 'preferences' : 'preset',
  )
  if (budget.available <= 0) throw new DomainError('INVALID_GENERATION_BUDGET')
  const options: Pick<SimpleStreamOptions, 'temperature' | 'maxTokens' | 'samplingParams'> = {}
  const temperature = settings.temperature ?? preferences.temperature
  if (temperature != null) options.temperature = temperature
  if (output != null || settings.contextWindow != null) options.maxTokens = budget.output
  const unsupported: string[] = []
  const thinking = nativeThinking(model, completion.reasoningEffort, unsupported)
  for (const field of Object.keys(samplingFields) as (keyof typeof samplingFields)[]) {
    const value = settings[field]
    if (value === undefined || (Array.isArray(value) && !value.length)) continue
    if (!accepts(model, field, mode)) {
      unsupported.push(field)
      continue
    }
    options.samplingParams ??= {}
    options.samplingParams[samplingFields[field]] = value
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
    for (const k of ['stream', 'n', 'showThoughts', 'logitBias', 'biasTerms'] as const)
      if (completion[k] !== undefined) unsupported.push(k)
  }
  return { budget, options, unsupported, completion: { ...completion }, thinking, createMeter }
}

export type GenerationPlan = ReturnType<typeof planGeneration>
