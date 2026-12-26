import type { DatabaseSync } from 'node:sqlite'
import type { z } from 'zod'
import { pluginChange } from '../../shared/plugins.ts'
import { Conflict } from '../i18n/index.ts'
import { transaction } from './database.ts'

const settings = pluginChange.omit({ revision: true })

export type PluginSettings = z.infer<typeof settings> & { revision: number }

export class PluginSettingsStore {
  private readonly db: DatabaseSync

  constructor(db: DatabaseSync) {
    this.db = db
  }

  read(id: string): PluginSettings {
    const row = this.db.prepare('SELECT revision, settings FROM plugin_settings WHERE id=?').get(id)
    if (!row) return { revision: 0, enabled: false, values: {} }
    return { revision: Number(row.revision), ...settings.parse(JSON.parse(String(row.settings))) }
  }

  write(id: string, revision: number, input: z.infer<typeof settings>): PluginSettings {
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
