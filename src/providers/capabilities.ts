import { existsSync } from 'node:fs'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import {
  assistantEndings,
  connectionDefaults,
  type Endpoint,
  effortLevels,
  inputModes,
  type LimitSource,
  type ModelCapacity,
  type ModelInfo,
  type ModelSettings,
  protocols,
  samplingPolicies,
  tokenEncodings,
  tokenFields,
} from '../../shared/endpoints.ts'
import type { Vault } from './credentials.ts'

export const contextWindow = z.number().int().min(256).max(10_000_000)
export const maxTokens = z.number().int().min(1).max(1_000_000)
const limits = z.strictObject({
  contextWindow: contextWindow.optional(),
  maxTokens: maxTokens.optional(),
  encoding: z.enum(tokenEncodings).optional(),
  calibrate: z.boolean().optional(),
  protocol: z.enum(protocols).optional(),
  tokenField: z.enum(tokenFields).optional(),
  input: z.enum(inputModes).optional(),
  lastAssistant: z.enum(assistantEndings).optional(),
  sampling: z.enum(samplingPolicies).optional(),
  reasoningBudget: z.boolean().optional(),
  efforts: z
    .union([
      z.literal('preserve'),
      z
        .array(z.enum(effortLevels))
        .max(effortLevels.length)
        .refine((a) => new Set(a).size === a.length),
    ])
    .optional(),
})
export const limitChange = z.strictObject({
  revision: z.number().int().positive(),
  model: z
    .string()
    .min(1)
    .max(200)
    .regex(/^[^\s\p{Cc}]+$/u),
  limits: limits.nullable(),
})

export const capabilitySchema = `
  CREATE TABLE IF NOT EXISTS model_capabilities (
    provider TEXT NOT NULL, model TEXT NOT NULL, source TEXT NOT NULL CHECK(source IN ('manual','reported')),
    metadata TEXT NOT NULL, PRIMARY KEY(provider,model,source)
  ) STRICT;
`

export function modelInfo(vault: Vault, provider: string, model: string): ModelInfo {
  if (!existsSync(vault.path())) return {}
  const rows = vault
    .openDatabase()
    .prepare('SELECT source,metadata FROM model_capabilities WHERE provider=? AND model=?')
    .all(provider, model)
  return Object.fromEntries(rows.map((row) => [String(row.source), limits.parse(JSON.parse(String(row.metadata)))]))
}

export function forgetModels(db: DatabaseSync, id: string, reportedOnly = false) {
  db.prepare(`DELETE FROM model_capabilities WHERE provider=? ${reportedOnly ? "AND source='reported'" : ''}`).run(id)
}

export function replaceListings(db: DatabaseSync, id: string, models: Map<string, ModelSettings>) {
  forgetModels(db, id, true)
  const insert = db.prepare("INSERT INTO model_capabilities VALUES(?,?,'reported',?)")
  for (const [model, info] of models) {
    if (Object.values(info).some((v) => v !== undefined)) insert.run(id, model, JSON.stringify(info))
  }
}

export function overrideLimits(db: DatabaseSync, id: string, change: z.infer<typeof limitChange>) {
  if (change.limits && Object.values(change.limits).some((v) => v !== undefined)) {
    db.prepare("INSERT OR REPLACE INTO model_capabilities VALUES(?,?,'manual',?)").run(
      id,
      change.model,
      JSON.stringify(change.limits),
    )
  } else
    db.prepare("DELETE FROM model_capabilities WHERE provider=? AND model=? AND source='manual'").run(id, change.model)
}

// A connection supplies defaults. Only model declarations, explicit overrides and
// the publishing administrator's limits constrain a preset.
export function compatibleCapacity(
  profile: Endpoint | undefined,
  { manual, reported }: ModelInfo,
  shared = false,
): ModelCapacity {
  const defaults = profile ?? connectionDefaults
  function resolve(field: 'contextWindow' | 'maxTokens'): [number, LimitSource] {
    const configured = manual?.[field]
    const remote = reported?.[field]
    if (configured !== undefined && (remote === undefined || configured <= remote)) return [configured, 'model']
    if (remote !== undefined) return [remote, 'provider']
    return [defaults[field], shared ? 'shared' : 'connection']
  }
  const [contextWindow, windowSource] = resolve('contextWindow')
  const [maxTokens, outputSource] = resolve('maxTokens')
  return { contextWindow, maxTokens, windowSource, outputSource, encoding: manual?.encoding ?? reported?.encoding }
}
