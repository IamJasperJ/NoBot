import { z } from 'zod'
import { actionInput, actionOptions, imageActionResult, pluginId } from './plugins.ts'

export const maxGeneratedRounds = 12
export const generatedRound = z.strictObject({
  value: actionInput,
  origin: pluginId.optional(),
  options: actionOptions,
  result: imageActionResult,
})
export type GeneratedRound = z.infer<typeof generatedRound>

export const generatedEntry = z.strictObject({
  id: z.string().uuid(),
  anchorId: z.number().int().positive().nullable(),
  messageId: z.number().int().positive().optional(),
  pluginId,
  actionId: pluginId,
  createdAt: z.number().int().nonnegative(),
})
export type GeneratedImage = z.infer<typeof generatedEntry> & {
  rounds: GeneratedRound[]
  index: number
}

export type ImagePreview = Omit<GeneratedImage, 'rounds'> & {
  count: number
  origin?: string
  actor?: string
  avatars: boolean
  background: boolean
  images: string[]
}
