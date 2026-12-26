import type { Api, Model, SimpleStreamOptions } from '@earendil-works/pi-ai'
import { z } from 'zod'
import { DomainError } from '../i18n/index.ts'
import type { Preferences } from '../storage/preferences.ts'
import { limits } from './budget.ts'
import { completionCounter } from './encoding.ts'
import { type TokenCounter, TokenMeter } from './token-counter.ts'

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

const imports = {
  contextWindow: 'openai_max_context',
  maxTokens: 'openai_max_tokens',
  temperature: 'temperature',
  ...samplingFields,
} as const

export function importGeneration(source: unknown) {
  const raw = z.record(z.string(), z.unknown()).parse(source)
  const values: Record<string, unknown> = {}
  for (const [field, key] of Object.entries(imports)) {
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

export function generationCapabilities(model: Model<Api>) {
  const optional = (Object.keys(samplingFields) as (keyof typeof samplingFields)[]).filter((key) =>
    accepts(model, key, 'extended'),
  )
  return {
    supported: ['contextWindow', 'maxTokens', 'temperature', ...optional],
    extendedSampling: optional.some((key) => extendedFields.has(key)),
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
    reasoning: model.reasoning,
  }
}

// Resolve the preset once so the preview, context budget and every tool round use the same settings.
export function planGeneration(
  model: Model<Api>,
  preferences: Pick<Preferences, 'temperature' | 'maxTokens' | 'thinking'>,
  settings: GenerationSettings = {},
  counter?: TokenCounter,
  mode: SamplingMode = 'standard',
  structured = false,
) {
  const window = Math.min(model.contextWindow, settings.contextWindow ?? model.contextWindow)
  const output = settings.maxTokens ?? preferences.maxTokens
  const budget = limits(model, output, window, structured)
  if (budget.available <= 0) throw new DomainError('INVALID_GENERATION_BUDGET')
  const options: Pick<SimpleStreamOptions, 'temperature' | 'maxTokens' | 'samplingParams'> = {}
  const temperature = settings.temperature ?? preferences.temperature
  if (temperature != null) options.temperature = temperature
  if (output != null || settings.contextWindow != null) options.maxTokens = budget.output
  const unsupported: string[] = []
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
        ? new TokenMeter(completionCounter(model.id), true)
        : undefined
  return { budget, options, unsupported, thinking: preferences.thinking, createMeter }
}

export type GenerationPlan = ReturnType<typeof planGeneration>
