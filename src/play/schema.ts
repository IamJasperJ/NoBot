import { z } from 'zod'
import { hasContent, playerContent } from '../../shared/images.ts'

export const lineText = z.string().trim().min(1).max(40000)
export const manualLine = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('player'), ...playerContent }).refine(hasContent),
  z.strictObject({ kind: z.literal('character'), target: z.string().uuid(), text: lineText }),
  z.strictObject({ kind: z.literal('narrator'), text: lineText }),
  z.strictObject({ kind: z.literal('comment'), text: lineText }),
])
export type ManualLine = z.infer<typeof manualLine>
export type MessageKind = ManualLine['kind'] | 'dialogue'
export const summaryText = z.string().trim().min(1).max(12000).nullable()
export const checkpointName = z.string().trim().min(1).max(100)
export const quickReplies = z
  .array(
    z.strictObject({
      label: z.string().trim().min(1).max(64),
      text: lineText,
    }),
  )
  .max(80)
  .refine((items) => new Set(items.map((item) => item.label)).size === items.length)
export type QuickReply = z.infer<typeof quickReplies>[number]
