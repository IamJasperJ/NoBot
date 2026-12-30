import { z } from 'zod'
import { isJsonValue } from '../../shared/variables.ts'

const maxScripts = 32
const maxBytes = 8 * 1024 * 1024
const script = z.strictObject({
  name: z.string().max(160),
  content: z.string().refine((s) => !!s.trim() && !s.includes('\0')),
  id: z.string().trim().min(1).max(160).optional(),
  enabled: z.boolean().optional(),
  info: z.string().max(4000).optional(),
  data: z
    .record(z.string(), z.unknown())
    .refine((x) => isJsonValue(x) && JSON.stringify(x).length <= 64000)
    .optional(),
  button: z
    .object({
      enabled: z.boolean().default(true),
      buttons: z
        .array(z.object({ name: z.string().min(1).max(100), visible: z.boolean().default(true) }))
        .max(32)
        .default([]),
    })
    .optional(),
  export_with: z.object({ data: z.boolean().optional(), button: z.boolean().optional() }).optional(),
})
export const storedScripts = z
  .array(script)
  .max(maxScripts)
  .refine((entries) => entries.reduce((n, item) => n + Buffer.byteLength(item.content), 0) <= maxBytes)
export type PresetScript = z.infer<typeof script>
function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

// Keep executable source outside the prompt. Disabled scripts are retained for explicit opt-in.
export function presetScripts(extensions: unknown, origin: 'preset' | 'character' = 'preset') {
  const ext = object(extensions)
  const settings = ext.tavern_helper
  const legacy = settings === undefined && origin === 'character'
  // Character exports also encode the settings as key/value pairs.
  if (Array.isArray(settings) && !settings.every((pair) => Array.isArray(pair) && typeof pair[0] === 'string'))
    return { scripts: [] as PresetScript[], skipped: 1 }
  const helper = object(Array.isArray(settings) ? Object.fromEntries(settings) : settings)
  const scripts: PresetScript[] = []
  let skipped = 0,
    remaining = maxBytes,
    entries = 256
  function visit(list: unknown, enabled: boolean, depth: number) {
    if (!Array.isArray(list)) {
      skipped++
      return
    }
    for (const [index, item] of list.entries()) {
      if (depth > 8 || entries-- <= 0 || scripts.length >= maxScripts) {
        skipped += list.length - index
        break
      }
      const entry = object(item)
      if (entry.type === 'folder') {
        const nested = legacy ? entry.value : (entry.scripts ?? entry.children)
        visit(nested, enabled && (entry.enabled === undefined || entry.enabled === true), depth + 1)
        continue
      }
      const {
        name,
        content,
        id,
        enabled: active,
        info,
        data,
        button,
        buttons,
        export_with,
      } = legacy && entry.value !== undefined ? object(entry.value) : entry
      if ((entry.type !== 'script' && !(legacy && entry.type === undefined)) || typeof content !== 'string') {
        skipped++
        continue
      }
      const bytes = Buffer.byteLength(content)
      const value = script.safeParse({
        name: typeof name === 'string' ? name.trim().slice(0, 160) : '',
        content,
        ...(id !== undefined && { id }),
        ...((!enabled || active !== true) && { enabled: false }),
        ...(info !== undefined && { info }),
        ...(data !== undefined && { data }),
        ...(legacy && buttons !== undefined ? { button: { buttons } } : button !== undefined && { button }),
        ...(export_with !== undefined && { export_with }),
      })
      if (bytes > remaining || !value.success) {
        skipped++
        continue
      }
      remaining -= bytes
      scripts.push(value.data)
    }
  }
  const tree = legacy ? ext.TavernHelper_scripts : helper.scripts
  if (tree !== undefined) visit(tree, helper.enabled === undefined || helper.enabled === true, 0)
  return { scripts, skipped }
}
