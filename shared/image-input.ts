import { z } from 'zod'
import { actionInput, inputSource, pluginId, pluginValues } from './plugins.ts'

export const imageTrigger = z.strictObject({ command: pluginId.optional(), text: z.string().max(40000) })
export const triggerResult = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('skip') }),
  z.strictObject({ kind: z.literal('edit') }),
  z.strictObject({ kind: z.literal('message'), text: z.string().min(1).max(500), error: z.boolean().optional() }),
  z.strictObject({ kind: z.literal('settings'), patch: pluginValues }),
  z.strictObject({
    kind: z.literal('generate'),
    input: actionInput.optional(),
    source: inputSource.optional(),
    overrides: pluginValues.optional(),
    parameters: pluginValues.optional(),
  }),
])
export type TriggerResult = z.infer<typeof triggerResult>
