import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { z } from 'zod'
import { type Endpoint, endpointBase } from '../../shared/endpoints.ts'
import { Conflict, DomainError } from '../i18n/index.ts'
import { authDatabasePath, openDatabase, write } from './credentials.ts'

export const endpointInput = z.strictObject({
  name: z.string().trim().min(1).max(80),
  baseUrl: z.string().trim().min(1).max(2048),
  apiKey: z.string().trim().min(1).max(10000).optional(),
  contextWindow: z.number().int().min(256).max(10_000_000).default(65536),
  maxTokens: z.number().int().min(1).max(1_000_000).default(8192),
})

const metadata = endpointInput.omit({ apiKey: true }).extend({ id: z.string(), revision: z.number().int().positive() })
const columns = 'id, name, base_url AS baseUrl, context_window AS contextWindow, max_tokens AS maxTokens, revision'
export function listEndpoints(): Endpoint[] {
  if (!existsSync(authDatabasePath)) return []
  return metadata.array().parse(openDatabase().prepare(`SELECT ${columns} FROM endpoints ORDER BY name`).all())
}

export function endpoint(id: string): Endpoint {
  const row = openDatabase().prepare(`SELECT ${columns} FROM endpoints WHERE id = ?`).get(id)
  if (!row) throw new DomainError('ENDPOINT_NOT_FOUND')
  return metadata.parse(row)
}
export function endpointKey(id: string) {
  const row = openDatabase().prepare('SELECT api_key,base_url FROM endpoints WHERE id=?').get(id)
  if (!row) throw new DomainError('ENDPOINT_NOT_FOUND')
  return { apiKey: String(row.api_key), baseUrl: String(row.base_url) }
}

export function saveEndpoint(input: z.infer<typeof endpointInput>, edit?: { id: string; revision: number }) {
  if (input.maxTokens >= input.contextWindow) throw new DomainError('INVALID_GENERATION_BUDGET')
  if (input.apiKey && /\s/.test(input.apiKey)) throw new DomainError('INVALID_API_KEY')
  return write(undefined, (db) => {
    const id = edit?.id ?? `endpoint-${randomUUID()}`
    const prior = edit && endpoint(id)
    const base = endpointBase(input.baseUrl, prior?.baseUrl)
    if (!base) throw new DomainError('INVALID_API_ENDPOINT')
    if (edit && edit.revision !== prior?.revision) throw new Conflict('ENDPOINT_CONFLICT')
    // Reuse a key only when the normalized endpoint matches exactly.
    if (!input.apiKey && prior?.baseUrl !== base) throw new DomainError('ENDPOINT_KEY_REQUIRED')
    if (db.prepare('SELECT 1 FROM endpoints WHERE name=? AND id<>?').get(input.name, id))
      throw new Conflict('ENDPOINT_NAME_TAKEN')
    db.prepare(`INSERT INTO endpoints (id,name,base_url,api_key,context_window,max_tokens,revision)
        VALUES (?,?,?,?,?,?,1) ON CONFLICT(id) DO UPDATE SET name=excluded.name,base_url=excluded.base_url,
        api_key=excluded.api_key,context_window=excluded.context_window,max_tokens=excluded.max_tokens,
        revision=endpoints.revision+1`).run(
      id,
      input.name,
      base,
      input.apiKey ?? endpointKey(id).apiKey,
      input.contextWindow,
      input.maxTokens,
    )
    return endpoint(id)
  })
}

export function removeEndpoint(id: string, revision: number, used: () => boolean) {
  return write(undefined, (db) => {
    if (used()) throw new Conflict('ENDPOINT_IN_USE')
    if (!db.prepare('DELETE FROM endpoints WHERE id=? AND revision=?').run(id, revision).changes)
      throw new Conflict('ENDPOINT_CONFLICT')
  })
}

export function redactEndpointKeys(message: string) {
  if (!existsSync(authDatabasePath)) return message
  for (const row of openDatabase().prepare('SELECT api_key FROM endpoints ORDER BY length(api_key) DESC').iterate())
    message = message.replaceAll(String(row.api_key), '***')
  return message
}
