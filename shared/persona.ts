import { z } from 'zod'

// Placement belongs to the player profile. Character prompts and explicit persona macros stay independent.
export const personaInjection = z.strictObject({
  position: z.enum(['prompt', 'noteBefore', 'noteAfter', 'depth', 'none']),
  depth: z.number().int().min(0).max(500).default(2),
  role: z.enum(['system', 'user', 'assistant']).default('system'),
})
export type PersonaInjection = z.infer<typeof personaInjection>
export const defaultPersonaInjection = personaInjection.parse({ position: 'prompt' })
