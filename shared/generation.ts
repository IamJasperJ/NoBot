import { z } from 'zod'
import { draftRequest } from './drafts.ts'
import { maxGenerationTimeout, protocols } from './endpoints.ts'
import { hasContent, playerContent } from './images.ts'
import type { DialogueView, PromptFilter } from './prompt-channel.ts'

export const chatPageSize = 60

const id = z.number().int().positive()
const key = z.string().uuid()

// A projection is valid for one submitted turn. The original input and stored dialogue are never replaced.
export const dialogue = z.strictObject({
  text: z.string().min(1).max(40000),
  previous: z.strictObject({ id, text: z.string().min(1).max(80000) }).optional(),
})
export type Dialogue = z.infer<typeof dialogue>
export const historyWindow = 256
// An outline contains only the order of public roles. The only permitted
// operation outside the text window is to omit a position from one request.
export const historyOutlineLimit = 50_000
// A null replacement omits one public message from this request. No role, tool or
// image fields can be supplied by the browser.
const replacement = z.strictObject({ id, text: z.string().min(1).max(80000).nullable() })
const historyChanges = z
  .array(replacement)
  .max(historyWindow)
  .refine(
    (changes) =>
      new Set(changes.map((c) => c.id)).size === changes.length &&
      changes.reduce((n, c) => n + (c.text?.length ?? 0), 0) <= 512000,
  )
// Counts apply to persisted public dialogue on the selected branch. The pending
// player input and replies generated in this turn are outside that sequence.
const keep = z.number().int().min(0).max(historyWindow).optional()
const retain = z
  .strictObject({ user: keep, assistant: keep })
  .refine((r) => r.user !== undefined || r.assistant !== undefined)
export const turnProjection = z.strictObject({
  retain: retain.optional(),
  omitEarlier: z
    .string()
    .min(1)
    .max(historyOutlineLimit)
    .regex(/^[01]+$/)
    .optional(),
  dialogue: dialogue.optional(),
  history: historyChanges.optional(),
})
export type TurnProjection = z.infer<typeof turnProjection>
// Browser grants are never forwarded to the compiler. Each contribution has a bounded, local identity.
export const promptInjection = z.strictObject({
  id: z.string().trim().min(1).max(128),
  position: z.enum(['before', 'after', 'in_chat', 'none']),
  depth: z.number().int().min(0).max(500),
  role: z.enum(['system', 'assistant', 'user']),
  content: z.string().max(12000),
  should_scan: z.boolean(),
})
export const promptInjections = z
  .array(promptInjection)
  .max(64)
  .refine((items) => new Set(items.map((p) => p.id)).size === items.length)
export type PromptInjection = z.infer<typeof promptInjections>[number]
export const injectedPrompts = z
  .array(z.strictObject({ token: key, prompts: promptInjections }))
  .max(32)
  .refine((sets) => sets.flatMap((s) => s.prompts).reduce((n, p) => n + p.content.length, 0) <= 64000)
export const browserContext = z.strictObject({
  isMobile: z.boolean(),
  firstDisplayed: id.optional(),
  injections: injectedPrompts.optional(),
  projection: turnProjection.extend({ channel: key.optional(), tokens: z.array(key).min(1).max(128) }).optional(),
})
export type BrowserContext = z.infer<typeof browserContext>
export type GenerationContext = Omit<BrowserContext, 'projection' | 'injections'> & {
  injections?: readonly PromptInjection[]
  input?: string
  history?: ReadonlyMap<number, string | null>
  retain?: TurnProjection['retain']
  windowStart?: number
  promptFilter?: PromptFilter
  afterCommit?: (revision: number) => void
  promptVariables?: boolean
  promptState?: { plugin: string; revision: number; dialogue?: DialogueView } & (
    | { preset: string }
    | { binding: string }
  )
}
const ask = z.strictObject({ type: z.literal('ask'), target: key.optional() })
const quiet = z.strictObject({ type: z.literal('quiet') })
const impersonate = z.strictObject({ type: z.literal('impersonate') })
const otherOperations = [
  z.strictObject({ type: z.literal('retry'), id, mode: z.enum(['swipe', 'regenerate']).optional() }),
  z.strictObject({ type: z.literal('follow'), target: key.optional() }),
  z.strictObject({ type: z.literal('continue') }),
  z.strictObject({ type: z.literal('summarize') }),
  z.strictObject({
    type: z.literal('auto'),
    count: z.number().int().min(1).max(8),
    delaySeconds: z.number().int().min(1).max(999).optional(),
  }),
] as const
export const operation = z.discriminatedUnion('type', [
  ask
    .extend({ ...playerContent, expanded: z.literal(true).optional(), commandInput: z.literal(true).optional() })
    .refine(hasContent),
  quiet.extend({ request: draftRequest }),
  impersonate.extend({ hint: z.string().trim().max(4000).optional() }),
  ...otherOperations,
])

// Command arguments are already expanded. A run must use the exact branch and revision that resolved them.
export const commandRun = z.strictObject({
  type: z.literal('run'),
  chatId: id,
  worldId: id,
  revision: z.number().int().nonnegative(),
  operation,
})

export function isDraftType(kind: string): kind is 'summarize' | 'impersonate' | 'quiet' {
  return kind === 'summarize' || kind === 'impersonate' || kind === 'quiet'
}

export function projectsDialogue(operation: Operation) {
  return !isDraftType(operation.type)
}

const draft = z.strictObject({
  speakerId: key.optional(),
  name: z.string().optional(),
  text: z.string(),
  tool: z.string().optional(),
})
// Public job snapshots must never echo the original input or private draft hints.
const publicOperation = z.discriminatedUnion('type', [ask, impersonate, quiet, ...otherOperations])
export function describeOperation(input: Operation): z.output<typeof publicOperation> {
  if (input.type === 'ask') return input.target ? { type: 'ask', target: input.target } : { type: 'ask' }
  if (input.type === 'quiet') return { type: 'quiet' }
  if (input.type === 'impersonate') return { type: 'impersonate' }
  return { ...input }
}
const count = z.number().int().nonnegative()
// Never persist unrecognized keys from provider payloads or arbitrary stop reasons.
export const controlNames = [
  'max_tokens',
  'max_completion_tokens',
  'max_output_tokens',
  'maxOutputTokens',
  'temperature',
  'top_p',
  'topP',
  'top_k',
  'topK',
  'top_a',
  'min_p',
  'frequency_penalty',
  'presence_penalty',
  'repetition_penalty',
  'seed',
  'reasoning_effort',
  'include_reasoning',
  'thinking',
  'reasoning',
  'thinkingConfig',
  'output_config',
  'stream_options',
  'n',
  'stop',
  'logit_bias',
  'tools',
  'tool_choice',
] as const
export const wireRequest = z.strictObject({
  protocol: z.enum([...protocols, 'native']),
  api: z.enum([
    'openai-completions',
    'openai-responses',
    'openai-codex-responses',
    'anthropic-messages',
    'google-generative-ai',
    'other',
  ]),
  stream: z.boolean(),
  role: z.enum(['system', 'user', 'assistant', 'tool']).optional(),
  prefix: z.boolean(),
  output: id.optional(),
  controls: z.array(z.enum(controlNames)).max(controlNames.length),
})
export type WireRequest = z.infer<typeof wireRequest>
export const wireResponse = z.strictObject({
  format: z.enum(['sse', 'json', 'events']),
  textDeltas: count,
  thinkingDeltas: count,
  textChars: count,
  thinkingChars: count,
  visible: z.boolean(),
  invalidEvents: count,
  finish: z
    .enum(['stop', 'length', 'tool_calls', 'function_call', 'content_filter', 'network_error', 'other'])
    .optional(),
})
export type WireResponse = z.infer<typeof wireResponse>
const requestTiming = z.strictObject({
  prepareMs: count,
  loreMs: count.optional(),
  waitMs: count,
  receiveMs: count.optional(),
})
export type RequestTiming = z.infer<typeof requestTiming>
export const generationDiagnostic = z.strictObject({
  timing: requestTiming.optional(),
  timeout: z
    .strictObject({
      phase: z.enum(['local', 'first', 'idle', 'buffered']),
      seconds: z.number().int().min(1).max(maxGenerationTimeout),
    })
    .optional(),
  sent: wireRequest.optional(),
  received: wireResponse.optional(),
  textDeltas: count.optional(),
  thinkingDeltas: count.optional(),
  code: z.string().regex(/^[A-Z][A-Z_0-9]*$/),
  stage: z.enum(['setup', 'request', 'response', 'filter', 'macros', 'commit']),
  model: z.string().max(200).optional(),
  elapsedMs: count,
  request: id.optional(),
  providerStatus: z.number().int().min(100).max(599).optional(),
  stopReason: z
    .enum(['pending', 'stop', 'length', 'toolUse', 'error', 'aborted', 'deferred', 'content_filter', 'network_error'])
    .optional(),
  inputTokens: count.optional(),
  outputTokens: count.optional(),
  reasoningTokens: count.optional(),
  cacheRead: count.optional(),
  cacheWrite: count.optional(),
  textChars: count.optional(),
  thinkingChars: count.optional(),
  filteredChars: count.optional(),
  finalChars: count.optional(),
})
export type GenerationDiagnostic = z.infer<typeof generationDiagnostic>

export const progress = z.strictObject({
  id: key,
  worldId: id,
  chatId: id,
  model: z.string(),
  operation: publicOperation,
  phase: z.enum(['writing', 'completed', 'cancelled', 'failed']),
  drafts: z.array(draft),
  saved: z.boolean(),
  swipeTarget: z.strictObject({ id, revision: id }).optional(),
  imageRevision: id.optional(),
  completedReplies: z.number().int().min(0).max(8).optional(),
  error: z.string().optional(),
  diagnostic: generationDiagnostic.optional(),
})
export const update = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('snapshot'), value: progress }),
  z.strictObject({ type: z.literal('text'), value: z.string() }),
])

export type Operation = z.infer<typeof operation>
export type Draft = z.infer<typeof draft>
export type Progress = z.infer<typeof progress>
export type Update = z.infer<typeof update>

export function isBusy(state: Progress) {
  return state.phase === 'writing'
}
