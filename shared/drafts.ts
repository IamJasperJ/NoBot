import { z } from 'zod'

const text = z
  .string()
  .max(40000)
  .refine((value) => !!value.trim())
const maxTokens = z.number().int().min(1).max(65536).optional()
const role = z.enum(['system', 'user', 'assistant'])

// The host retains control of the model, credentials, budget and tools.
export const draftRequest = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('context'), prompt: text, role: role.default('user'), maxTokens }),
  z.strictObject({
    mode: z.literal('raw'),
    messages: z
      .array(z.strictObject({ role, content: text }))
      .min(1)
      .max(128)
      .refine((rows) => rows.reduce((length, row) => length + row.content.length, 0) <= 80000),
    maxTokens,
  }),
])
export type DraftRequest = z.infer<typeof draftRequest>
export type DraftInput = z.input<typeof draftRequest>
