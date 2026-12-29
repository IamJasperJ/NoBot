import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { type ThemeInput, themeInput, themeRecord, themeSummary } from '../../shared/themes.ts'
import { Conflict, DomainError } from '../i18n/index.ts'
import { transaction } from './database.ts'

const summary = 'id, name, revision, updated_at AS updatedAt'

export class ThemeStore {
  private readonly db: DatabaseSync

  constructor(db: DatabaseSync) {
    this.db = db
  }

  list() {
    return themeSummary.array().parse(this.db.prepare(`SELECT ${summary} FROM themes ORDER BY name`).all())
  }

  get(id: string) {
    const row = this.db.prepare(`SELECT ${summary}, css, color_scheme AS colorScheme FROM themes WHERE id=?`).get(id)
    if (!row) throw new DomainError('THEME_NOT_FOUND')
    return themeRecord.parse(row)
  }

  create(input: ThemeInput) {
    const { name, css, colorScheme } = themeInput.parse(input)
    const id = randomUUID()
    return transaction(this.db, () => {
      const result = this.db
        .prepare(`INSERT INTO themes(id,name,css,color_scheme,revision,updated_at)
          VALUES(?,?,?,?,1,?) ON CONFLICT(name) DO NOTHING`)
        .run(id, name, css, colorScheme, Date.now())
      if (!result.changes) throw new Conflict('THEME_NAME_TAKEN')
      return this.get(id)
    })
  }

  update(id: string, revision: number, input: ThemeInput) {
    const { name, css, colorScheme } = themeInput.parse(input)
    return transaction(this.db, () => {
      if (this.db.prepare('SELECT 1 FROM themes WHERE name=? AND id<>?').get(name, id))
        throw new Conflict('THEME_NAME_TAKEN')
      const result = this.db
        .prepare(`UPDATE themes SET name=?, css=?, color_scheme=?, revision=revision+1, updated_at=max(updated_at+1,?)
          WHERE id=? AND revision=?`)
        .run(name, css, colorScheme, Date.now(), id, revision)
      if (!result.changes) throw new Conflict('THEME_CONFLICT')
      return this.get(id)
    })
  }

  remove(id: string, revision: number) {
    if (!this.db.prepare('DELETE FROM themes WHERE id=? AND revision=?').run(id, revision).changes)
      throw new Conflict('THEME_CONFLICT')
  }
}
