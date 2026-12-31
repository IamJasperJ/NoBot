import { z } from 'zod'

// Extra billable requests are an explicit device preference. Imported presets cannot enable them.
export const autoSwipe = z.strictObject({
  enabled: z.boolean().default(false),
  minimum: z.number().int().min(0).max(80000).default(0),
  blacklist: z.string().max(1024).default(''),
  threshold: z.number().int().min(0).max(1000).default(2),
  limit: z.number().int().min(1).max(5).default(1),
})
export type AutoSwipe = z.infer<typeof autoSwipe>

export function filtersReply(text: string, settings: AutoSwipe) {
  const value = text.trim()
  if (!settings.enabled || !value) return false
  if (value.length < settings.minimum) return true
  if (!settings.threshold || !settings.blacklist.trim()) return false
  // Keep the reference's case-insensitive word boundaries and repeated occurrences.
  // Only literal words are accepted here. Regex scripts have their own bounded executor.
  const terms = settings.blacklist
    .split(/[,，\n]/)
    .map((s) => s.trim())
    .filter(Boolean)
  if (!terms.length) return false
  const pattern = new RegExp(
    `\\b(?:${terms.map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})\\b`,
    'gi',
  )
  let count = 0
  while (pattern.test(value)) if (++count >= settings.threshold) return true
  return false
}
