import type { DatabaseSync } from 'node:sqlite'
import type { TavernProgress, TavernReport } from '../../../shared/tavern-import.ts'
import type { ChatStore } from '../../chats/store.ts'
import { Conflict, DomainError } from '../../i18n/index.ts'
import { isBusy } from '../../storage/database.ts'
import type { ZipSource } from '../zip.ts'
import { backupFiles } from './archive.ts'
import { importCatalog } from './catalog.ts'
import { resourceKey, type Selection, TavernContext } from './context.ts'
import { importDialogues } from './dialogue.ts'

export type Report = Omit<TavernReport, 'ticket'>

export { selectItems } from './context.ts'

// Exercise the same domain writes and foreign keys in both passes. A preview is
// always rolled back. No transaction survives while waiting for confirmation.
export function runImport(
  db: DatabaseSync,
  store: ChatStore,
  bytes: ZipSource,
  selection?: Selection,
  check: () => void = () => undefined,
  options: { copyConflicts?: boolean; progress?: (event: TavernProgress) => void } = {},
): Report {
  if (db.isTransaction) throw new Conflict('BACKUP_BUSY')
  const { files, ignored } = backupFiles(bytes)
  const ctx = new TavernContext(db, store, files, check, selection, options.copyConflicts, (processed, kind) =>
    options.progress?.({ processed, kind }),
  )
  if (ignored.size)
    ctx.warn(
      `${ctx.t('未处理的目录或文件', 'Ignored folders or files')} · ${Array.from(ignored).slice(0, 10).join(', ')}${ignored.size > 10 ? ' …' : ''}`,
    )
  if (ignored.has('secrets.json')) ctx.warn(ctx.t('未导入 API 密钥。', 'API credentials were excluded.'))
  try {
    db.exec('BEGIN IMMEDIATE')
    importCatalog(ctx)
    importDialogues(ctx)
    if (!selection && !ctx.items.length) throw new DomainError('BACKUP_EMPTY')
    if (selection) {
      const seen = new Set(ctx.items.map(resourceKey))
      for (const [key, item] of selection.preview) {
        if (seen.has(key)) continue
        if (ctx.has(item.kind) && item.status === 'ready') throw new Conflict('BACKUP_EXPIRED')
        ctx.items.push(item.status === 'ready' ? { ...item, status: 'skipped' } : item)
      }
    }
    check()
    db.exec(selection ? 'COMMIT' : 'ROLLBACK')
    return { items: ctx.items, warnings: [...ctx.warnings] }
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK')
    if (isBusy(error)) throw new Conflict('DATABASE_BUSY')
    throw error
  }
}
