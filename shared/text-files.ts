import { z } from 'zod'

export const maxTextFiles = 4
export const maxTextBytes = 128 * 1024
const encoder = new TextEncoder()
const plain = (s: string) => s.isWellFormed() && !s.includes('\0')
const textFile = z.strictObject({
  name: z
    .string()
    .min(1)
    .max(180)
    .regex(/^[^/\\]+\.(?:txt|md|markdown)$/i)
    .refine((name) => plain(name) && !/\p{Cc}/u.test(name)),
  text: z
    .string()
    .min(1)
    .max(maxTextBytes)
    .refine((text) => plain(text) && !!text.trim()),
  excluded: z.boolean().optional(),
})
export type TextFile = z.infer<typeof textFile>
export type FileSummary = Pick<TextFile, 'name' | 'excluded'> & { bytes: number }
export const textFiles = z
  .array(textFile)
  .min(1)
  .max(maxTextFiles)
  .refine((files) => files.reduce((n, file) => n + encoder.encode(file.text).length, 0) <= maxTextBytes)
export const fileChange = z.strictObject({
  index: z
    .number()
    .int()
    .min(0)
    .max(maxTextFiles - 1),
  action: z.enum(['include', 'exclude', 'remove']),
})
export type FileChange = z.infer<typeof fileChange>
