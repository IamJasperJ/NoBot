import type { DatabaseSync } from 'node:sqlite'
import { ZodError } from 'zod'
import type { TavernItem, TavernKind } from '../../../shared/tavern-import.ts'
import type { ChatStore } from '../../chats/store.ts'
import { Conflict, DomainError, translator } from '../../i18n/index.ts'
import { DEFAULT_WORLD_ID } from '../../worlds/world.ts'
import { fingerprint, type Resource, receipts } from './receipts.ts'

type Person = { id: string; name: string }
type Options = {
  copyName?: string
  matching?: () => string | undefined
  warnings?: string[]
  conflict?: boolean
  fingerprint?: string
}
export type Selection = { kinds: TavernKind[]; preview: Map<string, TavernItem> }
export function resourceKey(item: Pick<TavernItem, 'kind' | 'path'>) {
  return `${item.kind}/${item.path}`
}

export function selectItems(report: { items: TavernItem[] }, kinds: readonly TavernKind[]): Selection {
  return { kinds: [...kinds], preview: new Map(report.items.map((item) => [resourceKey(item), item])) }
}

export class TavernContext {
  readonly db: DatabaseSync
  readonly store: ChatStore
  readonly worldId = DEFAULT_WORLD_ID
  readonly files: ReadonlyMap<string, () => Buffer>
  readonly items: TavernItem[] = []
  readonly warnings = new Set<string>()
  readonly characters = new Map<string, Person>()
  readonly personas = new Map<string, Person>()
  readonly groupPersonas = new Map<string, string[]>()
  readonly presets = new Map<string, string>()
  readonly books = new Map<string, string>()
  readonly globalBooks: string[] = []
  defaultPersona?: string
  defaultPreset?: string
  readonly t: (zh: string, en: string) => string
  private readonly localize
  private readonly ledger
  private readonly digests = new Map<string, string>()
  private readonly selection?: Selection
  readonly check: () => void
  readonly copyConflicts: boolean
  private readonly progress?: (count: number, kind: Resource) => void

  constructor(
    db: DatabaseSync,
    store: ChatStore,
    files: ReadonlyMap<string, () => Buffer>,
    check: () => void,
    selection?: Selection,
    copyConflicts = false,
    progress?: (count: number, kind: Resource) => void,
  ) {
    this.copyConflicts = copyConflicts
    this.progress = progress
    this.db = db
    this.store = store
    this.check = check
    this.selection = selection
    const lang = store.preferences.read().language
    this.localize = translator(() => lang)
    this.t = (zh, en) => (lang === 'en' ? en : zh)
    this.ledger = receipts(db)
    this.files = new Map(
      Array.from(files, ([path, read]) => [
        path,
        () => {
          check()
          const bytes = read()
          if (!path.startsWith('user/') && !this.digests.has(path)) this.digests.set(path, fingerprint(bytes))
          return bytes
        },
      ]),
    )
  }

  has(kind: TavernKind) {
    return !this.selection || this.selection.kinds.includes(kind)
  }

  warn(message: string) {
    this.warnings.add(message)
  }

  text(path: string) {
    const bytes = this.files.get(path)?.()
    if (!bytes) throw new DomainError('INVALID_IMPORT_PAYLOAD')
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    } catch {
      throw new DomainError('INVALID_IMPORT_PAYLOAD')
    }
  }

  json(path: string): unknown {
    return JSON.parse(this.text(path))
  }

  skip(kind: Resource, path: string, reason: string) {
    this.items.push({ kind, path, title: path.split('/').at(-1)!, status: 'skipped', warnings: [reason] })
  }

  invalid(kind: Resource, path: string, reason: string) {
    this.items.push({ kind, path, title: path.split('/').at(-1)!, status: 'invalid', warnings: [reason] })
  }

  // A bad source may have created images or book entries before validation failed.
  // Keep those writes scoped to one item. An unexpected failure aborts the entire batch.
  attempt(kind: Resource, path: string, operation: () => void) {
    this.check()
    const planned = this.selection?.preview.get(resourceKey({ kind, path }))
    if (planned?.status === 'invalid' || planned?.status === 'conflict' || planned?.status === 'skipped') {
      this.items.push(planned)
      return
    }
    if (planned?.status === 'ready' && !this.has(kind)) {
      this.items.push({ ...planned, status: 'skipped' })
      return
    }
    const before = this.items.length
    this.db.exec('SAVEPOINT import_item')
    try {
      operation()
      if (this.items.length === before + 1 && this.items[before]!.status === 'skipped')
        this.db.exec('ROLLBACK TO import_item')
    } catch (error) {
      this.db.exec('ROLLBACK TO import_item')
      this.items.length = before
      if (error instanceof DomainError) {
        if (
          ['BACKUP_INVALID', 'BACKUP_LIMIT', 'BACKUP_EXPIRED', 'REQUEST_CANCELLED', 'DATABASE_BUSY'].includes(
            error.code,
          )
        )
          throw error
        this.invalid(kind, path, this.localize(error))
      } else if (error instanceof SyntaxError || error instanceof ZodError) {
        this.invalid(kind, path, this.t('文件格式或字段无效', 'Invalid file format or fields'))
      } else throw error
    } finally {
      this.db.exec('RELEASE import_item')
      this.progress?.(this.items.length, kind)
    }
  }

  add(kind: Resource, path: string, title: string, save: () => string | number | undefined, options: Options = {}) {
    this.check()
    const item: TavernItem = { kind, path, title, status: 'skipped', warnings: options.warnings ?? [] }
    this.items.push(item)
    const raw = options.fingerprint === undefined ? this.digests.get(path) : fingerprint(options.fingerprint)
    if (!raw) throw new Error('Resource must be read before registration')
    // Distinct checkpoint files can carry exactly the same transcript.
    const digest = ['chats', 'groups', 'books', 'presets'].includes(kind) ? fingerprint(`${path}\0${raw}`) : raw
    const previous = this.ledger.find(kind, digest) ?? options.matching?.()
    if (previous) {
      item.status = 'duplicate'
      if (kind === 'chats') item.chatId = Number(previous)
      return previous
    }
    if (!this.has(kind)) return
    const planned = this.selection?.preview.get(resourceKey(item))
    if (options.copyName && options.copyName !== title) {
      item.title = options.copyName
      item.warnings.push(this.t('同名资料另存为副本', 'Name in use. Saving a separate copy.'))
    }
    if (
      planned?.status === 'duplicate' ||
      (planned?.status === 'ready' && (options.conflict || planned.title !== item.title))
    )
      throw new Conflict('BACKUP_EXPIRED')
    if (options.conflict) {
      item.status = 'conflict'
      item.warnings.push(this.t('已保留现有资料', 'Existing data was preserved'))
      return
    }
    if (this.selection && planned?.status !== 'ready') throw new Conflict('BACKUP_EXPIRED')
    const saved = save()
    if (saved === undefined) return
    const id = String(saved)
    this.ledger.record(kind, digest, id)
    item.status = this.selection ? 'imported' : 'ready'
    if (this.selection && kind === 'chats') item.chatId = Number(id)
    return id
  }
}
