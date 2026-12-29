import { z } from 'zod'
import { hasContent, playerContent } from './images.ts'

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
export const turnProjection = z.strictObject({
  dialogue: dialogue.optional(),
  history: historyChanges.optional(),
})
export type TurnProjection = z.infer<typeof turnProjection>
export const browserContext = z.strictObject({
  isMobile: z.boolean(),
  firstDisplayed: id.optional(),
  projection: turnProjection.extend({ tokens: z.array(key).min(1).max(128) }).optional(),
})
export type BrowserContext = z.infer<typeof browserContext>
export type GenerationContext = Omit<BrowserContext, 'projection'> & {
  input?: string
  history?: ReadonlyMap<number, string | null>
}
const ask = z.strictObject({ type: z.literal('ask'), target: key.optional() })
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
  ask.extend(playerContent).refine(hasContent),
  impersonate.extend({ hint: z.string().trim().max(4000).optional() }),
  ...otherOperations,
])

const draft = z.strictObject({
  speakerId: key.optional(),
  name: z.string().optional(),
  text: z.string(),
  tool: z.string().optional(),
})
// Public job snapshots must never echo the original input or private draft hints.
const publicOperation = z.discriminatedUnion('type', [ask, impersonate, ...otherOperations])
export function describeOperation(input: Operation): z.output<typeof publicOperation> {
  if (input.type === 'ask') return input.target ? { type: 'ask', target: input.target } : { type: 'ask' }
  if (input.type === 'impersonate') return { type: 'impersonate' }
  return { ...input }
}
const count = z.number().int().nonnegative()
export const generationDiagnostic = z.strictObject({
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
