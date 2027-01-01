import { z } from 'zod'

const text = z
  .string()
  .max(40000)
  .refine((value) => !!value.trim())
const maxTokens = z.number().int().min(1).max(65536).optional()
const role = z.enum(['system', 'user', 'assistant'])

// The host retains control of the model, credentials, budget and tools.
const context = z.strictObject({ mode: z.literal('context'), prompt: text, role: role.default('user'), maxTokens })
const raw = z.strictObject({
  mode: z.literal('raw'),
  // A utility draft may opt out of preset thinking, but cannot request a larger reasoning budget.
  reasoningEffort: z.literal('none').optional(),
  messages: z
    .array(z.strictObject({ role, content: text }))
    .min(1)
    .max(128)
    .refine((rows) => rows.reduce((length, row) => length + row.content.length, 0) <= 80000),
  maxTokens,
})
// Only the host's confirmation dialog may opt into full profiles. Reject this flag at the iframe boundary.
export const panelDraftRequest = z.discriminatedUnion('mode', [context, raw])
export const draftRequest = z.discriminatedUnion('mode', [
  context.extend({ includeProfiles: z.literal(true).optional() }),
  raw,
])
export type DraftRequest = z.infer<typeof draftRequest>
export type DraftInput = z.input<typeof panelDraftRequest>

export type DraftResult = {
  text: string
  finishReason: 'stop' | 'length'
  truncated: boolean
  usage?: { inputTokens: number; outputTokens: number; cacheRead: number; cacheWrite: number; reasoningTokens?: number }
}

export function draftResult(text: string, truncated: boolean, usage?: DraftResult['usage']): DraftResult {
  return { text, truncated, finishReason: truncated ? 'length' : 'stop', ...(usage && { usage }) }
}
