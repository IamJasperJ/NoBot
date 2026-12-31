import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { z } from 'zod'
import {
  connectionDefaults,
  type Endpoint,
  endpointBase,
  maxGenerationTimeout,
  protocols,
} from '../../shared/endpoints.ts'
import { Conflict, DomainError } from '../i18n/index.ts'
import { contextWindow, forgetModels, type limitChange, maxTokens, overrideLimits } from './capabilities.ts'
import { overridesOutput } from './compatibility.ts'
import type { Vault } from './credentials.ts'
import { validateEndpoint } from './network.ts'

const key = z
  .string()
  .regex(/^[a-zA-Z][a-zA-Z0-9_.-]{0,98}$/)
  .refine((k) => !Object.hasOwn(Object.prototype, k) && k !== 'prototype')
const protectedBody =
  /^(?:model|messages|input|instructions|tools?|functions?|tool_choice|function_call|n|stream|store|logprobs|top_logprobs|user|previous_response_id|stream_options)$/i
// Request bodies are public in the editor, previews and saved request diagnostics.
function privateField(name: string) {
  const normalized = name.toLowerCase().replace(/[^a-z0-9]/g, '')
  return /apikey|authorization|password|passwd|secret|cookie|bearer|credentials?|headers?$|token$|^auth$|privatekey/.test(
    normalized,
  )
}
const restrictedHeader =
  /^(?:host|connection|content-.*|proxy-.*|transfer-encoding|accept|accept-encoding|cookie|origin|referer|sec-.*|upgrade|te|trailer|expect|forwarded|x-forwarded-.*|x-nobot)$/i
const bodyKey = key.refine((k) => !protectedBody.test(k) && !privateField(k))

// Bound work before any recursive schema or JSON stringification. Nested model settings may contain numeric keys.
function publicBody(body: unknown): body is Record<string, unknown> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false
  let remaining = 2048
  function visit(value: unknown, depth: number): boolean {
    if (depth > 16 || --remaining < 0) return false
    if (value === null || typeof value === 'boolean' || typeof value === 'string') return true
    if (typeof value === 'number') return Number.isFinite(value)
    if (Array.isArray(value)) return value.length <= remaining && value.every((v) => visit(v, depth + 1))
    if (typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) return false
    for (const field of Object.keys(value)) {
      if (
        depth === 0
          ? !bodyKey.safeParse(field).success
          : privateField(field) || Object.hasOwn(Object.prototype, field) || field === 'prototype'
      )
        return false
      if (!visit(Reflect.get(value, field), depth + 1)) return false
    }
    return true
  }
  return visit(body, 0)
}
const seconds = z.number().int().min(1).max(maxGenerationTimeout).optional()
const requestSettings = z.strictObject({
  auth: z.enum(['none', 'bearer']).optional(),
  timeouts: z.strictObject({ first: seconds, idle: seconds, buffered: seconds }).optional(),
  protocol: z.enum(['auto', ...protocols]).optional(),
  reasoning: z.boolean().optional(),
  body: z.custom<Record<string, unknown>>(publicBody).optional(),
  omit: z
    .array(z.union([bodyKey, z.literal('stream_options')]))
    .max(64)
    .optional(),
})
const headers = z.record(
  key.refine((k) => !restrictedHeader.test(k)),
  z
    .string()
    .trim()
    .min(1)
    .max(8192)
    .regex(/^[\x20-\x7e]+$/),
)
export const endpointInput = requestSettings.extend({
  // Keep previously saved settings readable so the owner can correct conflicting fields in the editor.
  body: requestSettings.shape.body.refine((body) => !overridesOutput({ body })),
  omit: requestSettings.shape.omit.refine((omit) => !overridesOutput({ omit })),
  name: z.string().trim().min(1).max(80),
  baseUrl: z.string().trim().min(1).max(2048),
  apiKey: z.string().trim().min(1).max(10000).optional(),
  headers: headers.optional(),
  contextWindow: contextWindow.default(connectionDefaults.contextWindow),
  maxTokens: maxTokens.default(connectionDefaults.maxTokens),
})

const columns = `e.id,e.name,e.base_url AS baseUrl,e.context_window AS contextWindow,e.max_tokens AS maxTokens,e.revision,
  coalesce(o.settings,'{}') AS settings,(SELECT json_group_array(key) FROM json_each(o.headers)) AS names
  FROM endpoints e LEFT JOIN endpoint_options o ON o.endpoint=e.id`

function metadata(row: Record<string, unknown>): Endpoint {
  const { settings, names, ...rest } = row
  return {
    ...rest,
    ...requestSettings.parse(JSON.parse(String(settings))),
    headerNames: JSON.parse(String(names)),
  } as Endpoint
}
// A provider may echo only the credential portion of an Authorization header.
export function protectedValues(values: Iterable<string>) {
  const secrets = new Set<string>()
  for (const raw of values) {
    if (!raw) continue
    secrets.add(raw)
    const token = /^(?:Bearer|Basic|Token)\s+(.+)$/i.exec(raw)?.[1]
    if (token) secrets.add(token)
  }
  return [...secrets].sort((a, b) => b.length - a.length)
}

export type Endpoints = ReturnType<typeof createEndpoints>
export type EndpointKey = ReturnType<Endpoints['endpointKey']>
export function createEndpoints(vault: Vault, restricted: boolean) {
  const { openDatabase, write, path } = vault
  function listEndpoints(): Endpoint[] {
    if (!existsSync(path())) return []
    return openDatabase().prepare(`SELECT ${columns} ORDER BY e.name`).all().map(metadata)
  }
  function endpoint(id: string) {
    const row = openDatabase().prepare(`SELECT ${columns} WHERE e.id = ?`).get(id)
    if (!row) throw new DomainError('ENDPOINT_NOT_FOUND')
    return metadata(row)
  }
  function endpointKey(id: string) {
    const row = openDatabase()
      .prepare(`SELECT api_key,base_url,coalesce(headers,'{}') AS headers
    FROM endpoints LEFT JOIN endpoint_options ON endpoint=id WHERE id=?`)
      .get(id)
    if (!row) throw new DomainError('ENDPOINT_NOT_FOUND')
    return {
      apiKey: String(row.api_key),
      baseUrl: String(row.base_url),
      headers: headers.parse(JSON.parse(String(row.headers))),
    }
  }

  // Addresses, credentials and request policy form one revision. Never carry private headers across a URL change.
  function saveEndpoint(input: z.infer<typeof endpointInput>, edit?: { id: string; revision: number }) {
    if (input.maxTokens >= input.contextWindow) throw new DomainError('INVALID_GENERATION_BUDGET')
    if (input.apiKey && /\s/.test(input.apiKey)) throw new DomainError('INVALID_API_KEY')
    return write(undefined, (db) => {
      const id = edit?.id ?? `endpoint-${randomUUID()}`
      const prior = edit && endpoint(id)
      const base = endpointBase(input.baseUrl, prior?.baseUrl)
      if (!base) throw new DomainError('INVALID_API_ENDPOINT')
      validateEndpoint(base, restricted)
      if (edit && edit.revision !== prior?.revision) throw new Conflict('ENDPOINT_CONFLICT')
      if (prior && prior.baseUrl !== base && db.prepare('SELECT 1 FROM shared_models WHERE endpoint_id=?').get(id))
        throw new Conflict('SHARED_ENDPOINT_IN_USE')
      const saved = prior?.baseUrl === base ? endpointKey(id) : undefined
      const auth = input.auth ?? prior?.auth ?? 'bearer'
      const apiKey = auth === 'none' ? '' : (input.apiKey ?? saved?.apiKey)
      if (auth === 'bearer' && !apiKey) throw new DomainError('ENDPOINT_KEY_REQUIRED')
      const custom = input.headers ?? saved?.headers ?? {}
      const names = Object.keys(custom).map((k) => k.toLowerCase())
      if (!saved) forgetModels(db, id)
      else if (input.apiKey || input.headers || auth !== prior?.auth) forgetModels(db, id, true)
      const timeouts = input.timeouts ?? (saved ? prior?.timeouts : undefined)
      const settings = {
        auth,
        timeouts: timeouts && Object.keys(timeouts).length ? timeouts : undefined,
        body: input.body ?? (saved ? prior?.body : undefined),
        omit: input.omit ?? (saved ? prior?.omit : undefined),
        protocol: input.protocol ?? (saved ? prior?.protocol : undefined),
        reasoning: input.reasoning ?? (saved ? prior?.reasoning : undefined),
      }
      const secret = JSON.stringify(custom)
      const params = JSON.stringify(settings)
      if (
        names.length > 32 ||
        new Set(names).size !== names.length ||
        secret.length > 32768 ||
        params.length > 65536 ||
        (auth === 'bearer' && names.includes('authorization')) ||
        (auth === 'none' && input.apiKey) ||
        overridesOutput(settings) ||
        settings.omit?.some((k) => Object.hasOwn(settings.body ?? {}, k))
      )
        throw new DomainError('INVALID_CUSTOM_REQUEST')
      if (db.prepare('SELECT 1 FROM endpoints WHERE name=? AND id<>?').get(input.name, id))
        throw new Conflict('ENDPOINT_NAME_TAKEN')
      db.prepare(`INSERT INTO endpoints (id,name,base_url,api_key,context_window,max_tokens,revision)
        VALUES (?,?,?,?,?,?,1) ON CONFLICT(id) DO UPDATE SET name=excluded.name,base_url=excluded.base_url,
        api_key=excluded.api_key,context_window=excluded.context_window,max_tokens=excluded.max_tokens,
        revision=endpoints.revision+1`).run(id, input.name, base, apiKey ?? '', input.contextWindow, input.maxTokens)
      db.prepare(`INSERT INTO endpoint_options VALUES(?,?,?) ON CONFLICT(endpoint) DO UPDATE SET
      headers=excluded.headers, settings=excluded.settings`).run(id, secret, params)
      return endpoint(id)
    })
  }
  // A model override belongs to this URL and connection revision, including published models.
  function setModelLimits(id: string, change: z.infer<typeof limitChange>) {
    const { revision, model, limits } = change
    if (limits?.maxTokens != null && limits.contextWindow != null && limits.maxTokens >= limits.contextWindow)
      throw new DomainError('INVALID_GENERATION_BUDGET')
    return write(undefined, (db) => {
      const prior = endpoint(id)
      if (prior.revision !== revision) throw new Conflict('ENDPOINT_CONFLICT')
      if (id.length + model.length + 1 > 200 || redactEndpointKeys(model) !== model)
        throw new DomainError('INVALID_MODEL_NAME')
      overrideLimits(db, id, change)
      db.prepare('UPDATE endpoints SET revision=revision+1 WHERE id=?').run(id)
      return endpoint(id)
    })
  }

  function removeEndpoint(id: string, revision: number, used: () => boolean) {
    return write(undefined, (db) => {
      if (used() || db.prepare('SELECT 1 FROM shared_models WHERE endpoint_id=?').get(id))
        throw new Conflict('ENDPOINT_IN_USE')
      if (!db.prepare('DELETE FROM endpoints WHERE id=? AND revision=?').run(id, revision).changes)
        throw new Conflict('ENDPOINT_CONFLICT')
      db.prepare('DELETE FROM endpoint_options WHERE endpoint=?').run(id)
      forgetModels(db, id)
    })
  }

  function redactEndpointKeys(message: string) {
    if (!existsSync(path())) return message
    const rows = openDatabase()
      .prepare(`SELECT api_key AS secret FROM endpoints WHERE api_key<>''
    UNION SELECT value FROM endpoint_options,json_each(headers)`)
      .all()
    for (const value of protectedValues(rows.map((row) => String(row.secret))))
      message = message.replaceAll(value, '***')
    return message
  }

  return { listEndpoints, endpoint, endpointKey, saveEndpoint, setModelLimits, removeEndpoint, redactEndpointKeys }
}
