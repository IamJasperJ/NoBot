import { z } from 'zod'

export const removalLimit = 1000
const id = z.number().int().positive()
const revision = z.number().int().nonnegative()
const chat = z.strictObject({ mode: z.literal('chat') })
const subtree = z.strictObject({ mode: z.literal('subtree'), id })
const messages = z.strictObject({
  mode: z.literal('messages'),
  ids: z
    .array(id)
    .min(1)
    .max(removalLimit)
    .refine((ids) => new Set(ids).size === ids.length),
})
export const removalRequest = z.discriminatedUnion('mode', [
  chat.extend({ revision }),
  subtree.extend({ revision }),
  messages.extend({ revision }),
])
export type Removal = z.infer<typeof chat> | z.infer<typeof subtree> | z.infer<typeof messages>
export type RemovalPreview = { count: number; offPath: number; revision: number }
