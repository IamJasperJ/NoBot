import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import type { DatabaseSync } from 'node:sqlite'
import type { z } from 'zod'
import { type ProfileWrite, profileSummary, savedProfile } from '../../shared/plugin-form.ts'
import { pluginChange } from '../../shared/plugins.ts'
import { Conflict, DomainError } from '../i18n/index.ts'
import type { Vault } from '../providers/credentials.ts'
import { transaction } from './database.ts'

const settings = pluginChange.omit({ revision: true })

export type PluginSettings = z.infer<typeof settings> & { revision: number }

export type SecretUpdate = { name: string; secret: string | null; baseUrl?: string }

function decodeProfile({ payload, ...row }: Record<string, unknown>) {
  return savedProfile.parse({ ...row, values: JSON.parse(String(payload)) })
}

export class PluginSettingsStore {
  private readonly db: DatabaseSync

  private readonly vault: Vault
  constructor(db: DatabaseSync, vault: Vault) {
    this.vault = vault
    this.db = db
  }

  read(id: string): PluginSettings {
    const row = this.db.prepare('SELECT revision, settings FROM plugin_settings WHERE id=?').get(id)
    if (!row) return { revision: 0, enabled: false, values: {} }
    return { revision: Number(row.revision), ...settings.parse(JSON.parse(String(row.settings))) }
  }

  profileSummaries(plugin: string) {
    return this.db
      .prepare('SELECT id,revision,name FROM plugin_profiles WHERE plugin=? ORDER BY name')
      .all(plugin)
      .map((row) => profileSummary.parse(row))
  }

  profile(plugin: string, by: 'id' | 'name', value: string) {
    const row = this.db
      .prepare(
        `SELECT id,revision,name,payload FROM plugin_profiles WHERE plugin=? AND ${by === 'id' ? 'id' : 'name'}=?`,
      )
      .get(plugin, value)
    return row ? decodeProfile(row) : null
  }

  updateProfile(plugin: string, write: ProfileWrite) {
    return transaction(this.db, () => {
      if (write.op === 'remove') {
        const { changes } = this.db
          .prepare('DELETE FROM plugin_profiles WHERE plugin=? AND id=? AND revision=?')
          .run(plugin, write.id, write.revision)
        if (!changes) throw new Conflict('PLUGIN_PROFILE_CONFLICT')
        return null
      }
      const id = write.op === 'create' ? randomUUID() : write.id
      const existing = this.db
        .prepare('SELECT id FROM plugin_profiles WHERE plugin=? AND name=?')
        .get(plugin, write.name)
      if (existing && existing.id !== id) throw new Conflict('PLUGIN_PROFILE_CONFLICT')
      const payload = JSON.stringify(write.values)
      // The expression index covers both quota checks without reading other profile bodies.
      const quota = this.db
        .prepare(
          'SELECT count(*) n,coalesce(sum(length(CAST(payload AS BLOB))),0) total FROM plugin_profiles WHERE plugin=? AND id<>?',
        )
        .get(plugin, id)!
      if (Number(quota.n) >= 100 || Number(quota.total) + Buffer.byteLength(payload) > 2 * 1024 * 1024)
        throw new DomainError('PLUGIN_PROFILE_LIMIT')
      const saved =
        write.op === 'create'
          ? this.db
              .prepare(
                'INSERT INTO plugin_profiles(plugin,id,revision,name,payload) VALUES(?,?,1,?,?) RETURNING id,revision,name',
              )
              .get(plugin, id, write.name, payload)
          : this.db
              .prepare(
                'UPDATE plugin_profiles SET revision=revision+1,name=?,payload=? WHERE plugin=? AND id=? AND revision=? RETURNING id,revision,name',
              )
              .get(write.name, payload, plugin, id, write.revision)
      if (!saved) throw new Conflict('PLUGIN_PROFILE_CONFLICT')
      return profileSummary.parse(saved)
    })
  }

  private secretRows(id: string, urls: Map<string, string | undefined>, includeValue: boolean) {
    if (!urls.size || !existsSync(this.vault.path())) return []
    const fields = includeValue ? 'name,base_url,secret' : 'name,base_url'
    return this.vault
      .openDatabase()
      .prepare(`SELECT ${fields} FROM plugin_secrets WHERE plugin=?`)
      .all(id)
      .filter((row) => {
        const key = String(row.name)
        const url = urls.get(key)
        return urls.has(key) && (url === undefined ? row.base_url === null : String(row.base_url ?? '') === url)
      })
  }
  configuredSecrets(id: string, urls: Map<string, string | undefined>) {
    return this.secretRows(id, urls, false).map((row) => String(row.name))
  }
  secrets(id: string, urls: Map<string, string | undefined>) {
    return new Map(this.secretRows(id, urls, true).map((row) => [String(row.name), String(row.secret)]))
  }

  write(
    id: string,
    revision: number,
    input: z.infer<typeof settings>,
    secrets: readonly SecretUpdate[] = [],
  ): PluginSettings {
    if (!secrets.length) return this.writeSettings(id, revision, input)
    // Attach only for a credential change. Ordinary chat writes must not acquire the auth database lock.
    this.vault.openDatabase()
    this.db.prepare('ATTACH DATABASE ? AS credentials').run(this.vault.path())
    try {
      return transaction(this.db, () => {
        const result = this.writeSettings(id, revision, input)
        const put = this.db.prepare(
          'INSERT OR REPLACE INTO credentials.plugin_secrets(plugin,name,secret,base_url) VALUES(?,?,?,?)',
        )
        const clear = this.db.prepare('DELETE FROM credentials.plugin_secrets WHERE plugin=? AND name=?')
        for (const field of secrets) {
          if (field.secret === null) clear.run(id, field.name)
          else put.run(id, field.name, field.secret, field.baseUrl ?? null)
        }
        return result
      })
    } finally {
      this.db.exec('DETACH DATABASE credentials')
    }
  }
  private writeSettings(id: string, revision: number, input: z.infer<typeof settings>): PluginSettings {
    const next = settings.parse(input)
    const data = JSON.stringify(next)
    return transaction(this.db, () => {
      // Only the first save may insert. Stale writes must neither replace newer settings nor recreate a deleted record.
      const result =
        revision === 0
          ? this.db
              .prepare('INSERT INTO plugin_settings(id,revision,settings) VALUES(?,1,?) ON CONFLICT(id) DO NOTHING')
              .run(id, data)
          : this.db
              .prepare('UPDATE plugin_settings SET settings=?, revision=revision+1 WHERE id=? AND revision=?')
              .run(data, id, revision)
      if (!result.changes) throw new Conflict('PLUGIN_SETTINGS_CONFLICT')
      return { revision: revision + 1, ...next }
    })
  }
}
