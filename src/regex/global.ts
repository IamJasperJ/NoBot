import type { DatabaseSync, StatementSync } from 'node:sqlite'
import { z } from 'zod'
import { importedPatternLimit, importedReplacementLimit, presetRuleLimit } from '../../shared/regex.ts'
import { Conflict, DomainError } from '../i18n/index.ts'
import { transaction } from '../storage/database.ts'
import { parseImportedRules } from './card.ts'

export const globalRegexSchema = `
  CREATE TABLE IF NOT EXISTS global_regex(
    id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL,
    scripts TEXT NOT NULL CHECK(json_valid(scripts))
  ) STRICT;
`

const source = z.strictObject({
  user_input: z.boolean(),
  ai_output: z.boolean(),
  slash_command: z.boolean(),
  world_info: z.boolean(),
  reasoning: z.boolean(),
})
const depth = z.number().int().min(0).max(10000).nullable()
const row = z.strictObject({
  id: z.string().min(1).max(180),
  script_name: z.string().trim().min(1).max(120),
  enabled: z.boolean(),
  find_regex: z
    .string()
    .min(1)
    .max(importedPatternLimit + 7),
  replace_string: z.string().max(importedReplacementLimit),
  trim_strings: z.array(z.string().max(512)).max(32),
  source,
  destination: z.strictObject({ display: z.boolean(), prompt: z.boolean() }),
  run_on_edit: z.boolean(),
  min_depth: depth,
  max_depth: depth,
  substitute_regex: z.union([z.literal(0), z.literal(1), z.literal(2)]).optional(),
})
export const globalPatch = z.strictObject({
  revision: z.number().int().nonnegative(),
  rules: z.array(row).max(presetRuleLimit),
})
type Rows = z.infer<typeof row>[]
const placements = { user_input: 1, ai_output: 2, slash_command: 3, world_info: 5, reasoning: 6 }

function compile(revision: number, rules: Rows) {
  if (new Set(rules.map((r) => r.id)).size !== rules.length) throw new DomainError('REGEX_INVALID')
  const raw = rules.map((r) => ({
    id: r.id,
    scriptName: r.script_name,
    disabled: !r.enabled,
    findRegex: r.find_regex,
    replaceString: r.replace_string,
    trimStrings: r.trim_strings,
    placement: (Object.keys(placements) as (keyof typeof placements)[])
      .filter((k) => r.source[k])
      .map((k) => placements[k]),
    markdownOnly: r.destination.display,
    promptOnly: r.destination.prompt,
    runOnEdit: r.run_on_edit,
    minDepth: r.min_depth,
    maxDepth: r.max_depth,
    substituteRegex: r.substitute_regex,
  }))
  const parsed = parseImportedRules(raw, { char: 'NoBot', user: 'User' }, 'preset')
  const active = parsed.rules.flatMap(({ view, rule }) => {
    if (!rule || view.partial) throw new DomainError('REGEX_INVALID')
    return view.defaultEnabled ? [{ ...rule, origin: 'global' as const }] : []
  })
  return { revision, rules, active }
}
const cache = new WeakMap<DatabaseSync, ReturnType<typeof compile>>()
const statements = new WeakMap<DatabaseSync, StatementSync>()
export function globalRules(db: DatabaseSync) {
  const cached = cache.get(db)
  let query = statements.get(db)
  if (!query) {
    query = db.prepare('SELECT revision,CASE WHEN revision<>? THEN scripts END AS scripts FROM global_regex WHERE id=1')
    statements.set(db, query)
  }
  const row = query.get(cached?.revision ?? 0)
  if (!row) return { revision: 0, rules: [], active: [] }
  if (cached && row.revision === cached.revision) return cached
  const result = compile(Number(row.revision), JSON.parse(String(row.scripts)))
  if (!db.isTransaction) cache.set(db, result)
  return result
}
export function replaceGlobal(db: DatabaseSync, revision: number, rules: Rows) {
  const scripts = JSON.stringify(rules)
  if (Buffer.byteLength(scripts) > 2 * 1024 * 1024) throw new DomainError('REGEX_LIMIT')
  compile(revision + 1, rules)
  return transaction(db, () => {
    if (globalRules(db).revision !== revision) throw new Conflict('REGEX_CONFLICT')
    db.prepare(
      'INSERT INTO global_regex VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,scripts=excluded.scripts',
    ).run(revision + 1, scripts)
    return revision + 1
  })
}
