import { z } from 'zod'

// Bound the local matcher independently of any model's wire format.
// Spaces and line breaks are valid markers, only empty slots are placeholders.
export const maxStopSequences = 64
export const maxStopLength = 512
export const stopSequences = z.array(z.string().min(1).max(maxStopLength)).max(maxStopSequences)
