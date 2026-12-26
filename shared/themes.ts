import { z } from 'zod'

export const cssLimit = 128 * 1024

export const themeInput = z.strictObject({
  name: z
    .string()
    .trim()
    .min(1)
    .max(80)
    .regex(/^[^\p{Cc}\p{Zl}\p{Zp}]+$/u),
  css: z
    .string()
    .max(cssLimit)
    .refine((text) => !text.includes('\0')),
  colorScheme: z.enum(['dark', 'light']),
})

export const themeSummary = z.strictObject({
  id: z.string().uuid(),
  name: themeInput.shape.name,
  revision: z.number().int().positive(),
  updatedAt: z.number().int().positive(),
})
export const themeRecord = themeSummary.extend(themeInput.shape)

export type ThemeInput = z.infer<typeof themeInput>
export type ThemeSummary = z.infer<typeof themeSummary>
export type ThemeRecord = z.infer<typeof themeRecord>
