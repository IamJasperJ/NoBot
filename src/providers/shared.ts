import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import type { ManagedModel, Publication, PublishedModel } from '../../shared/accounts.ts'
import { Conflict, DomainError } from '../i18n/index.ts'
import { modelInfo } from './capabilities.ts'
import type { Vault } from './credentials.ts'
import { createEndpoints, protectedValues } from './endpoints.ts'

// A publication identifies one model on a named administrator connection. There is no
// account switch or credential copy, and member requests cannot supply an endpoint ID.
export function sharedModels(vault: Vault) {
  const { openDatabase, write } = vault
  const { endpoint, endpointKey } = createEndpoints(vault, false)

  function list(): PublishedModel[] {
    if (!existsSync(vault.path())) return []
    return openDatabase()
      .prepare('SELECT id,name FROM shared_models ORDER BY name')
      .all()
      .map((row) => ({ id: String(row.id), name: String(row.name) }))
  }
  function manage(): ManagedModel[] {
    if (!existsSync(vault.path())) return []
    return openDatabase()
      .prepare('SELECT * FROM shared_models ORDER BY name')
      .all()
      .map((row) => ({
        id: String(row.id),
        name: String(row.name),
        model: String(row.model),
        endpoint: String(row.endpoint_id),
      }))
  }
  function publish(input: Publication) {
    return write(undefined, (db) => {
      const profile = endpoint(input.endpoint)
      if (profile.revision !== input.revision) throw new Conflict('ENDPOINT_CONFLICT')
      const key = endpointKey(input.endpoint)
      if (
        protectedValues([key.apiKey, ...Object.values(key.headers)]).some((v) =>
          [input.name, input.model].some((s) => s === v || (v.length >= 8 && s.includes(v))),
        )
      )
        throw new DomainError('INVALID_MODEL_NAME')
      const id = randomUUID()
      if (
        !db
          .prepare('INSERT INTO shared_models VALUES(?,?,?,?) ON CONFLICT DO NOTHING')
          .run(id, input.endpoint, input.model, input.name).changes
      )
        throw new Conflict('SHARED_MODEL_EXISTS')
      return { id, name: input.name }
    })
  }
  function revoke(id: string) {
    return write(undefined, (db) => {
      if (!db.prepare('DELETE FROM shared_models WHERE id=?').run(id).changes)
        throw new Conflict('SHARED_MODEL_UNAVAILABLE')
    })
  }
  function lookup(id: string) {
    const row = openDatabase().prepare('SELECT * FROM shared_models WHERE id=?').get(id)
    if (!row) throw new DomainError('SHARED_MODEL_UNAVAILABLE')
    const profile = endpoint(String(row.endpoint_id))
    const model = String(row.model)
    return { profile, model, name: String(row.name), info: modelInfo(vault, profile.id, model) }
  }
  function connection(id: string) {
    const { profile } = lookup(id)
    // Recheck before subsequent tool rounds so a revoked or reconfigured share cannot keep using old credentials.
    return {
      ...endpointKey(profile.id),
      requestFields: { body: profile.body, omit: profile.omit },
      authorize: () => {
        const latest = lookup(id)
        if (latest.profile.revision !== profile.revision) throw new Conflict('SHARED_MODEL_UNAVAILABLE')
      },
    }
  }
  return { list, manage, publish, revoke, lookup, connection }
}
export type SharedModels = ReturnType<typeof sharedModels>
