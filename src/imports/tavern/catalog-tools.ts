import { hash } from 'node:crypto'
import { z } from 'zod'
import { presetRuleLimit } from '../../../shared/regex.ts'
import { importLoreSettings } from '../../lore/settings.ts'
import { replySetInput } from '../../play/quick-replies.ts'
import { quickReplies } from '../../play/schema.ts'
import { preparePresetImport } from '../../prompt/import.ts'
import { parseImportedRules } from '../../regex/card.ts'
import { globalPatch } from '../../regex/global.ts'
import { catalogName } from './catalog-links.ts'
import type { TavernContext } from './context.ts'

export function importPresets(ctx: TavernContext, scanning: unknown) {
  const names = new Set(ctx.store.prompts.list().map((preset) => preset.name))
  const scan = scanning ? readScan(scanning) : undefined
  for (const path of ctx.files.keys()) {
    const name = /^OpenAI Settings\/([^/]+)\.json$/i.exec(path)?.[1]
    if (!name) continue
    ctx.attempt('presets', path, () => {
      const source = ctx.json(path)
      const { preset, report, scripts } = preparePresetImport(source, name)
      const warnings: string[] = []
      // World Info scan settings are global in a Tavern backup. Scope them to the new presets only.
      if (scanning && source && typeof source === 'object' && !('world_info_settings' in source)) {
        if (scan) Object.assign(preset, scan)
        else warnings.push(ctx.t('未应用无效的世界书扫描设置', 'Invalid world info scan settings were not applied'))
      }
      const omitted = report.blocked.length + report.unsupported.length
      if (omitted)
        warnings.push(`${ctx.t('已跳过受限或不支持的字段', 'Restricted or unsupported fields skipped')} × ${omitted}`)
      if (report.scriptsBlocked)
        warnings.push(`${ctx.t('已跳过助手脚本', 'Helper scripts skipped')} × ${report.scriptsBlocked}`)
      if (scripts.length)
        warnings.push(
          `${ctx.t('含助手脚本，请确认来源可信', 'Includes helper scripts. Verify the source')} × ${scripts.length}`,
        )
      if (report.regex && report.regex.count > report.regex.available)
        warnings.push(ctx.t('部分预设正则不可用', 'Some preset regexes are unavailable'))
      const display = catalogName(ctx, names, preset.name)
      const id = ctx.add(
        'presets',
        path,
        preset.name,
        () => {
          const saved = ctx.store.prompts.create({ ...preset, name: display }, { scripts })
          names.add(display)
          return saved.id
        },
        { conflict: names.has(display), copyName: display, warnings },
      )
      if (id) ctx.presets.set(name, id)
    })
  }
}

function readScan(value: unknown) {
  try {
    return importLoreSettings(value)
  } catch (error) {
    if (!(error instanceof z.ZodError)) throw error
  }
}

const reply = z.object({
  label: z.string().optional(),
  title: z.string().optional(),
  message: z.string().optional(),
  mes: z.string().optional(),
})

export function importReplies(ctx: TavernContext) {
  const key = (name: string) => name.toLowerCase()
  const names = new Set(ctx.store.quickReplies.list().map(({ name }) => key(name)))
  for (const path of ctx.files.keys()) {
    const filename = /^QuickReplies\/([^/]+)\.json$/i.exec(path)?.[1]
    if (!filename) continue
    ctx.attempt('quickReplies', path, () => {
      const raw = z
        .object({
          name: z.string().optional(),
          qrList: z.unknown().optional(),
          quickReplySlots: z.unknown().optional(),
        })
        .parse(ctx.json(path))
      const rows = z
        .array(z.unknown())
        .max(1000)
        .parse(raw.qrList ?? raw.quickReplySlots)
      const labels = new Set<string>()
      const replies = []
      for (const [index, row] of rows.entries()) {
        const item = reply.safeParse(row).data
        if (!item) continue
        const data = quickReplies.element.safeParse({
          label: item.label?.trim() || item.title?.trim() || `#${index + 1}`,
          text: item.message ?? item.mes,
        }).data
        if (!data || labels.has(data.label) || replies.length >= 80) continue
        labels.add(data.label)
        replies.push(data)
      }
      if (!replies.length) {
        const reason = rows.length
          ? ctx.t('没有可用的快捷回复', 'No usable quick replies')
          : ctx.t('空快捷回复集', 'Empty quick reply set')
        return ctx.skip('quickReplies', path, reason)
      }
      const input = replySetInput.parse({ name: raw.name || filename, replies })
      const name = catalogName(ctx, names, input.name, 80, key)
      const warnings = [
        ctx.t('仅保存为手动模板，不迁移自动触发器', 'Manual templates only. Auto-execution is not imported'),
      ]
      if (rows.length > replies.length)
        warnings.push(
          `${ctx.t('已跳过空白、重名或超限的回复', 'Empty, duplicate or oversized replies skipped')} × ${rows.length - replies.length}`,
        )
      ctx.add(
        'quickReplies',
        path,
        input.name,
        () => {
          const saved = ctx.store.quickReplies.save({ ...input, name })
          names.add(key(name))
          return saved.id
        },
        { conflict: names.has(key(name)), copyName: name, warnings },
      )
    })
  }
}

// Compile with the same parser used by cards and presets. Publish the validated batch once.
export function importGlobalRegex(ctx: TavernContext, source: unknown) {
  if (source == null || !ctx.has('regex')) return
  const { revision, rules } = ctx.store.regex.global()
  const original = rules.length
  let bytes = Buffer.byteLength(JSON.stringify(rules))
  const ids = new Set(rules.map((rule) => rule.id))
  const parsed = parseImportedRules(source, { user: 'User', char: 'NoBot' }, 'preset')
  if (parsed.truncated)
    ctx.warn(`${ctx.t('已跳过超出上限的全局正则', 'Extra global regexes skipped')} × ${parsed.truncated}`)
  for (const { rule, view } of parsed.rules) {
    const path = `settings.json#regex/${view.index}`
    if (!rule || view.partial) {
      ctx.invalid('regex', path, ctx.t('正则或应用范围不受支持', 'Unsupported regex or placement'))
      continue
    }
    ctx.attempt('regex', path, () => {
      const has = (position: number) => view.placements?.includes(position)
      const fingerprint = JSON.stringify(Array.isArray(source) ? source[view.index] : null)
      const data = globalPatch.shape.rules.element.parse({
        id: view.id || hash('sha256', fingerprint),
        script_name: view.name,
        enabled: false,
        find_regex: view.pattern,
        replace_string: view.replacement,
        trim_strings: view.trimStrings,
        source: { user_input: has(1), ai_output: has(2), slash_command: has(3), world_info: has(5), reasoning: has(6) },
        destination: view.destination,
        run_on_edit: view.runOnEdit ?? false,
        min_depth: view.minDepth,
        max_depth: view.maxDepth,
        substitute_regex: view.substituteRegex,
      })
      const size = Buffer.byteLength(JSON.stringify(data)) + Number(rules.length > 0)
      const full = rules.length >= presetRuleLimit || bytes + size > 2 * 1024 * 1024
      ctx.add(
        'regex',
        path,
        view.name,
        () => {
          rules.push(data)
          bytes += size
          ids.add(data.id)
          return data.id
        },
        {
          fingerprint,
          conflict: full || ids.has(data.id),
          warnings: [
            full
              ? ctx.t('全局正则已达上限', 'Global regex limit reached')
              : ctx.t('默认停用，请检查后手动开启', 'Disabled until manually reviewed and enabled'),
          ],
        },
      )
    })
  }
  if (rules.length !== original) ctx.store.regex.replaceGlobal({ revision, rules })
}
