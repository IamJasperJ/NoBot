import { z } from 'zod'
import {
  type ExchangePreset,
  exportCompletion,
  globalOrderId,
  type ImportReport,
  type OrderProfiles,
  type PresetFormat,
  presetArchive,
  promptBlockLimit,
} from '../../shared/prompt-exchange.ts'
import { summarizePresetRegex } from '../regex/preset.ts'
import { type Preset, presetSchema } from './preset.ts'
import { type PresetScript, storedScripts } from './scripts.ts'

const selectedOrder = z.object({
  character_id: z.union([z.number(), z.string().max(256)]).optional(),
  order: z
    .array(z.object({ identifier: z.string().min(1).max(128), enabled: z.boolean().default(true) }))
    .max(promptBlockLimit),
})

export const promptOrders = z.array(selectedOrder).max(300)
export const orderProfiles = z
  .strictObject({
    active: z.number().int().nonnegative(),
    groups: promptOrders.min(1),
  })
  .refine(({ active, groups }) => active < groups.length && !groups[active]!.order.length)

const archive = z.strictObject({
  spec: z.literal(presetArchive),
  version: z.literal(1),
  preset: presetSchema,
  orderProfiles: orderProfiles.optional(),
  scripts: storedScripts.optional(),
})

export function hasVariableWrites(order: Preset['order'], definitions: ReadonlyMap<string, Preset['prompts'][number]>) {
  return order.some(
    (slot) =>
      slot.enabled &&
      /\{\{\s*(?:setvar|addvar|incvar|decvar|deletevar|flushvar|setvarkey|setvarindex)\b/i.test(
        definitions.get(slot.identifier)?.content ?? '',
      ),
  )
}

export type PreparedPreset = { preset: ExchangePreset; scripts: PresetScript[]; report: ImportReport }

export function readArchive(source: unknown, name?: string): PreparedPreset {
  const { preset, scripts = [], orderProfiles } = archive.parse(source)
  return {
    preset: {
      ...preset,
      ...(name !== undefined && { name: presetSchema.shape.name.parse(name) }),
      ...(orderProfiles && { orderProfiles }),
    },
    scripts,
    report: {
      variableMacros: hasVariableWrites(preset.order, new Map(preset.prompts.map((p) => [p.identifier, p]))),
      regex: preset.regex && summarizePresetRegex(preset.regex),
      applied: ['preset', ...(orderProfiles ? ['prompt_order'] : []), ...(scripts.length ? ['scripts'] : [])],
      blocked: [],
      unsupported: [],
      conflicts: [],
      orderId: orderProfiles?.groups[orderProfiles.active]?.character_id?.toString(),
    },
  }
}

export function captureOrders(
  groups: OrderProfiles['groups'] | undefined,
  selected: OrderProfiles['groups'][number] | undefined,
  usable: (slot: Preset['order'][number]) => boolean,
) {
  if (
    !groups ||
    !selected ||
    (groups.length === 1 && (selected.character_id === undefined || selected.character_id === globalOrderId))
  )
    return
  const active = groups.indexOf(selected)
  return {
    active,
    groups: groups.map((group, i) => ({ ...group, order: i === active ? [] : group.order.filter(usable) })),
  }
}

export function encodePreset(
  preset: Preset,
  format: PresetFormat,
  profiles?: OrderProfiles,
  scripts: PresetScript[] = [],
) {
  if (format === 'completion') {
    const portable: ExchangePreset = profiles ? { ...preset, orderProfiles: profiles } : preset
    return exportCompletion(portable, scripts)
  }
  if (!profiles && !scripts.length) return preset
  return { spec: presetArchive, version: 1, preset, orderProfiles: profiles, scripts }
}
