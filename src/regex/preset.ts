import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { type PresetRegex, type PresetRuleSet, presetRuleLimit } from '../../shared/regex.ts'
import type { ChatCursor } from '../chats/store.ts'
import type { ProjectionRule } from './apply.ts'
import { parseImportedRules } from './card.ts'

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

const fields = [
  'id',
  'scriptName',
  'findRegex',
  'replaceString',
  'trimStrings',
  'placement',
  'disabled',
  'markdownOnly',
  'promptOnly',
  'runOnEdit',
  'substituteRegex',
  'minDepth',
  'maxDepth',
]

// The two extension keys can mirror the same scripts. A declared native list, including an empty
// one, is authoritative. Never combine the lists or carry the assistant's program into a preset.
export function presetExtensions(value: unknown) {
  const ext = record(value)
  const secondary = record(record(ext.SPreset).RegexBinding).regexes
  const primary = ext.regex_scripts
  const source = primary === undefined ? 'SPreset' : 'regex_scripts'
  const raw = source === 'SPreset' ? secondary : primary
  if (!Array.isArray(raw) || !raw.length) return { invalid: raw !== undefined && !Array.isArray(raw) }
  const mirror = new Map<string, boolean>()
  if (source === 'regex_scripts' && Array.isArray(secondary))
    for (const item of secondary.slice(0, presetRuleLimit)) {
      const { id, disabled } = record(item)
      if (typeof id === 'string') mirror.set(id, disabled === true)
    }
  const conflicts: number[] = []
  const scripts = raw.slice(0, presetRuleLimit).map((item, index) => {
    const data = record(item)
    if (typeof data.id === 'string' && mirror.has(data.id) && mirror.get(data.id) !== (data.disabled === true))
      conflicts.push(index)
    return Object.fromEntries(fields.filter((key) => Object.hasOwn(data, key)).map((key) => [key, data[key]]))
  })
  const regex: PresetRegex = { source, scripts, conflicts, truncated: raw.length - scripts.length }
  return { regex, summary: summarizePresetRegex(regex) }
}

export function summarizePresetRegex(regex: PresetRegex) {
  const { source, scripts, conflicts } = regex
  const views = parseImportedRules(scripts, { char: 'NoBot', user: 'User' }, 'preset').rules.map((r) => r.view)
  return {
    source,
    count: scripts.length,
    conflicts,
    truncated: regex.truncated,
    available: views.filter((v) => !v.problem).length,
    defaults: views.filter((v) => v.defaultEnabled && !v.problem).length,
    interactive: views.filter((v) => v.problem === 'interactive').length,
    richText: views.filter((v) => v.richText).length,
  }
}

type Batch = { view: PresetRuleSet; active: ProjectionRule[] }
// Presets may be large. Look up the active ID and revision first, and avoid loading any inactive text.
const latest = new WeakMap<
  DatabaseSync,
  {
    id: string
    revision: number
    fingerprint: string
    name: string
    regex?: PresetRegex
    parsed?: ReturnType<typeof parseImportedRules>
  }
>()
export function presetRules(db: DatabaseSync, chat: ChatCursor): Batch | undefined {
  const row = db
    .prepare(`SELECT p.id,p.revision,r.enabled,r.fingerprint
    FROM chats c JOIN worlds w ON w.id=c.world_id JOIN prompt_presets p ON p.id=coalesce(c.prompt_preset,w.prompt_preset)
    LEFT JOIN preset_regex r ON r.chat_id=c.id AND r.preset_id=p.id
    WHERE c.id=? AND c.world_id=?`)
    .get(chat.id, chat.worldId)
  if (!row) return
  const id = String(row.id)
  let cached = latest.get(db)
  if (!cached || cached.id !== id || cached.revision !== row.revision || db.isTransaction) {
    const data = db
      .prepare(
        "SELECT definition->'$.regex' AS regex,json_extract(definition,'$.name') AS name FROM prompt_presets WHERE id=?",
      )
      .get(id)!
    const regex: PresetRegex | undefined = typeof data.regex === 'string' ? JSON.parse(data.regex) : undefined
    cached = {
      id,
      revision: Number(row.revision),
      name: String(data.name),
      regex,
      fingerprint: createHash('sha256')
        .update(JSON.stringify(regex?.scripts ?? []))
        .digest('hex'),
      parsed: regex && parseImportedRules(regex.scripts, { char: 'NoBot', user: 'User' }, 'preset'),
    }
    if (!db.isTransaction) latest.set(db, cached)
  }
  const { parsed, regex, fingerprint, name } = cached
  if (!parsed || !regex || !parsed.rules.length) return
  // No row inherits the preset. An explicit empty selection stays off across revisions.
  // Index-based selections must not silently enable different rules after a reorder.
  const mode =
    row.enabled === null ? 'default' : row.fingerprint === fingerprint || row.enabled === '[]' ? 'custom' : 'stale'
  const enabled = mode === 'custom' ? new Set<number>(JSON.parse(String(row.enabled))) : undefined
  const active: ProjectionRule[] = []
  const rules = parsed.rules.map(({ view, rule }) => {
    if (!rule || !(mode === 'default' ? view.defaultEnabled : enabled?.has(view.index))) return { ...view }
    active.push(rule)
    return { ...view, enabled: true }
  })
  return {
    view: {
      presetId: id,
      mode,
      name,
      fingerprint,
      rules,
      conflicts: regex.conflicts,
      source: regex.source,
      truncated: regex.truncated,
    },
    active,
  }
}
