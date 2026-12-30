import { hash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import type { BookFormat, Mappings } from '../../shared/lorebook.ts'
import { Conflict, DomainError } from '../i18n/index.ts'
import { WorkerQueue } from '../runtime/worker-queue.ts'
import { transaction } from '../storage/database.ts'
import { DEFAULT_WORLD_ID } from '../worlds/world.ts'
import { type BookMeta, type BookReport, type BookSource, decodeBook, encodeBook } from './book-format.ts'
import { assignEntryIds, ensureEntryId } from './book-identity.ts'
import { bookEntries, bookView, catalog, pageEntries, personaChoices } from './book-view.ts'
import { entrySchema, type LoreEntry, type LoreStore, publicEntry } from './store.ts'
import { encodeWorldInfo } from './world-info-format.ts'

export const bookName = z.string().trim().min(1).max(120)
export const bookDescription = z.string().max(40000)
export const bookDetails = z.strictObject({ name: bookName, description: bookDescription.default('') })

export type BookDownload = { file: string; world: number; id: string; chat?: number; format: BookFormat }
const downloads = new WorkerQueue<BookDownload, ArrayBuffer>({
  url: new URL('./book-worker.ts', import.meta.url),
  timeout: 30000,
  busy: 'BOOK_EXPORT_BUSY',
  failed: 'BOOK_EXPORT_FAILED',
})

type View = ReturnType<typeof bookView>
type BookRevision = Pick<View['info'], 'id' | 'revision'>
type Change = 'edit' | 'add' | 'hide'

// 删除关联会话或角色会级联删除绑定，未必改变书本身的版本。凭据只覆盖实际导出范围。
function exportStamp(world: number, chat: number | undefined, info: View['info']) {
  return hash(
    'sha256',
    JSON.stringify([
      world,
      chat,
      info.id,
      info.revision,
      info.scope,
      info.worldLinked,
      info.cardId,
      info.actors.toSorted(),
      info.personas.toSorted(),
    ]),
  )
}

// Fields are scalars or arrays. JSON Merge Patch uses null to remove omitted fields.
function diff(parent: Record<string, unknown>, next: Record<string, unknown>) {
  const changes: Record<string, unknown> = {}
  for (const key of new Set([...Object.keys(parent), ...Object.keys(next)])) {
    if (JSON.stringify(parent[key] ?? null) !== JSON.stringify(next[key] ?? null)) changes[key] = next[key] ?? null
  }
  return changes
}

export class BookLibrary {
  private readonly db: DatabaseSync
  private readonly lore: LoreStore
  constructor(db: DatabaseSync, lore: LoreStore) {
    this.db = db
    this.lore = lore
  }

  list(world: number, chat?: number) {
    return catalog(this.db, world, chat)
  }

  personaChoices(world: number) {
    return personaChoices(this.db, world)
  }

  active(world: number, chat?: number) {
    return catalog(this.db, world, chat, 'active').map(
      ({ id, name, count, cardId, cardBudget, actors, personas, worldLinked, linked }) => ({
        id,
        name,
        count,
        cardId,
        cardBudget,
        actors,
        personas,
        worldLinked,
        linked,
      }),
    )
  }

  private touch(world: number, id: string, time: number, owner: number | null) {
    this.db.prepare('UPDATE lorebooks SET revision=revision+1,updated_at=? WHERE id=?').run(time, id)
    this.lore.bookChanged(world, id, owner)
  }

  private modify(
    world: number,
    id: string,
    revision: number,
    chat: number | undefined,
    fn: (view: View, time: number) => void,
    binding = false,
  ) {
    return transaction(this.db, () => {
      const view = bookView(this.db, world, id, chat, revision)
      if (!binding && view.info.readOnly) throw new Conflict('BOOK_NEEDS_SCOPE')
      // A shared revision prevents saving stale edits after the book's inheritance changes.
      const time = Math.max(Date.now(), view.info.updatedAt + 1)
      fn(view, time)
      this.touch(world, id, time, binding ? (chat ?? null) : view.owner)
      return bookView(this.db, world, id, chat).info
    })
  }

  private write(world: number, view: View, entry: string, kind: Change, patch: object, time: number) {
    const { owner, info } = view
    if (kind === 'add') ensureEntryId(this.db, info.id, entry)
    if (kind === 'edit' && !Object.keys(patch).length) {
      this.db
        .prepare('DELETE FROM lorebook_overrides WHERE book_id=? AND chat_id IS ? AND entry_id=?')
        .run(info.id, owner, entry)
      return
    }
    this.db
      .prepare(`INSERT INTO lorebook_overrides(world_id,chat_id,book_id,entry_id,kind,patch,updated_at)
      VALUES(?,?,?,?,?,?,?) ON CONFLICT DO UPDATE SET kind=excluded.kind,patch=excluded.patch,updated_at=excluded.updated_at`)
      .run(world, owner, info.id, entry, kind, JSON.stringify(patch), time)
  }
  private insertEntries(world: number, book: string, sources: BookSource[], mode: 'create' | 'defer' | 'append') {
    const insert = this.db.prepare(
      'INSERT INTO book_entries(id,book_id,definition,original,updated_at) VALUES(?,?,?,?,?)',
    )
    const restrict =
      mode === 'defer' ? this.db.prepare('INSERT INTO card_entry_filters(entry_id,book_id,rules) VALUES(?,?,?)') : null
    const rows = sources.map(({ entry, original }) => ({
      entry,
      original,
      id: randomUUID(),
      uid: original?.uid ?? original?.id,
    }))
    if (mode !== 'append') assignEntryIds(this.db, book, rows)
    for (const { entry, original, id } of rows) {
      if (mode === 'append') ensureEntryId(this.db, book, id)
      const rules = restrict && entry.visibility?.length ? entry.visibility : undefined
      const data = rules ? { ...entry, visibility: undefined } : entry
      insert.run(id, book, this.lore.encode(world, data), original ? JSON.stringify(original) : null, Date.now())
      if (restrict && rules) restrict.run(id, book, JSON.stringify(rules))
    }
  }
  create(world: number, data: z.input<typeof bookDetails>, raw?: unknown, bindings?: Mappings | 'defer') {
    const parsed = raw === undefined ? null : decodeBook(raw, bindings)
    const { name, description } = bookDetails.parse({
      name: data.name,
      description: data.description ?? parsed?.description,
    })
    const {
      entries,
      skipped,
      issues = [],
      name: _title,
      description: _desc,
      ...metadata
    } = parsed ?? { entries: [], skipped: 0, name, description, extensions: {} }
    return transaction(this.db, () => {
      const id = randomUUID()
      this.db
        .prepare(
          `INSERT INTO lorebooks(id,world_id,name,description,metadata,revision,updated_at) VALUES(?,?,?,?,?,1,?)`,
        )
        .run(id, world, name, description, JSON.stringify(metadata), Date.now())
      this.insertEntries(world, id, entries, bindings === 'defer' ? 'defer' : 'create')
      this.lore.bookChanged(world, id)
      return { id, count: entries.length, skipped, ...(issues.length && { issues }) }
    })
  }

  copy(world: number, id: string, revision: number, name: string, chat?: number) {
    return transaction(this.db, () => {
      const { info } = bookView(this.db, world, id, chat, revision)
      const copy = randomUUID()
      this.db
        .prepare(`INSERT INTO lorebooks(id,world_id,name,description,metadata,revision,updated_at)
        VALUES(?,?,?,?,?,1,?)`)
        .run(
          copy,
          world,
          bookName.parse(name),
          info.description,
          JSON.stringify(this.metadata(world, info)),
          Date.now(),
        )
      const insert = this.db.prepare(
        'INSERT INTO book_entries(id,book_id,definition,original,updated_at) VALUES(?,?,?,?,?)',
      )
      const rows = this.db.prepare(
        `${bookEntries} SELECT definition,original,updated_at,uid FROM resolved ORDER BY depth,seq`,
      )
      const identities = this.db.prepare('INSERT INTO book_entry_ids(book_id,entry_id,uid) VALUES(?,?,?)')
      let count = 0
      for (const row of rows.iterate({ world, book: id, chat: chat ?? null })) {
        const entry = randomUUID()
        insert.run(entry, copy, row.definition!, row.original!, row.updated_at!)
        identities.run(copy, entry, row.uid!)
        count++
      }
      this.lore.bookChanged(world, copy)
      return { id: copy, count }
    })
  }

  // Resolve only the requested names or canonical source identifiers. Ambiguous names require manual selection.
  references(world: number, character: string, targets: { key: string; name?: string; source?: string }[]) {
    const result = new Map<string, { id: string; revision: number; linked: boolean; count: number }>()
    if (!targets.length) return result
    // Drive indexed lookups from the small reference list, independent of the catalog size.
    const rows = this.db.prepare(`WITH lookup AS (
      SELECT value->>'key' AS key,value->>'name' AS name,value->>'source' AS source FROM json_each($targets)
    ), matches AS (
      SELECT l.key,b.id FROM lookup l CROSS JOIN lorebooks b ON b.world_id=$world AND b.name=l.name
      UNION ALL
      SELECT l.key,s.book_id FROM lookup l CROSS JOIN lorebook_sources s ON s.world_id=$world AND s.source=l.source
    ), unique_books AS (SELECT key,min(id) AS id FROM matches GROUP BY key HAVING count(*)=1)
    SELECT u.key,b.id,b.revision,
      EXISTS(SELECT 1 FROM character_lorebooks WHERE world_id=$world AND character_id=$character AND book_id=b.id) AS linked,
      (SELECT count(*) FROM book_entries WHERE book_id=b.id) AS n
    FROM unique_books u JOIN lorebooks b ON b.id=u.id`)
    for (const row of rows.iterate({ world, character, targets: JSON.stringify(targets) })) {
      result.set(String(row.key), {
        id: String(row.id),
        revision: Number(row.revision),
        linked: !!row.linked,
        count: Number(row.n),
      })
    }
    return result
  }

  hasSource(world: number, source: string) {
    return !!this.db.prepare('SELECT 1 FROM lorebook_sources WHERE world_id=? AND source=?').get(world, source)
  }

  importSource(world: number, source: string, name: string, raw: unknown) {
    return transaction(this.db, () => {
      if (this.hasSource(world, source)) throw new Conflict('BOOK_SOURCE_EXISTS')
      const saved = this.create(world, { name }, raw)
      if (!saved.count) throw new DomainError('EMPTY_LOREBOOK')
      this.db
        .prepare('INSERT INTO lorebook_sources(world_id,book_id,source) VALUES(?,?,?)')
        .run(world, saved.id, source)
      return saved
    })
  }

  private requireCharacter(world: number, character: string) {
    const actor = this.db
      .prepare(`SELECT 1 FROM characters c WHERE c.id=? AND c.archived_at IS NULL
      AND (?=? OR EXISTS(SELECT 1 FROM world_characters w WHERE w.character_id=c.id AND w.world_id=?))`)
      .get(character, world, DEFAULT_WORLD_ID, world)
    if (!actor) throw new DomainError('WORLD_CHARACTER_UNAVAILABLE')
  }

  // 同时检查旧书与新书的版本，避免覆盖其他窗口刚修改的绑定。
  linkPersona(world: number, persona: string, previous: BookRevision | null, next: BookRevision | null) {
    return transaction(this.db, () => {
      const current = this.db
        .prepare('SELECT book_id FROM persona_lorebooks WHERE world_id=? AND character_id=?')
        .get(world, persona)
      if (current?.book_id !== previous?.id) throw new Conflict('BOOK_CONFLICT')
      if (next) this.requireCharacter(world, persona)
      const books = [previous, next].flatMap((ref) =>
        ref ? [bookView(this.db, world, ref.id, undefined, ref.revision).info] : [],
      )
      if (previous?.id === next?.id) return
      if (next)
        this.db
          .prepare(`INSERT INTO persona_lorebooks(world_id,character_id,book_id) VALUES(?,?,?)
            ON CONFLICT(world_id,character_id) DO UPDATE SET book_id=excluded.book_id`)
          .run(world, persona, next.id)
      else this.db.prepare('DELETE FROM persona_lorebooks WHERE world_id=? AND character_id=?').run(world, persona)
      for (const book of books) this.touch(world, book.id, Math.max(Date.now(), book.updatedAt + 1), null)
    })
  }

  linkCharacter(world: number, id: string, revision: number, character: string, enabled: boolean) {
    return this.modify(
      world,
      id,
      revision,
      undefined,
      () => {
        if (enabled) {
          this.requireCharacter(world, character)
          this.db
            .prepare(
              'INSERT INTO character_lorebooks(world_id,character_id,book_id) VALUES(?,?,?) ON CONFLICT DO NOTHING',
            )
            .run(world, character, id)
        } else
          this.db
            .prepare('DELETE FROM character_lorebooks WHERE world_id=? AND character_id=? AND book_id=?')
            .run(world, character, id)
      },
      true,
    )
  }

  link(world: number, id: string, revision: number, chat: number | null, enabled: boolean) {
    if (chat === null && world === DEFAULT_WORLD_ID) throw new DomainError('BOOK_WORLD_DISABLED')
    return this.modify(
      world,
      id,
      revision,
      chat ?? undefined,
      () => {
        if (chat === null) {
          if (enabled)
            this.db
              .prepare('INSERT INTO world_lorebooks(world_id,book_id) VALUES(?,?) ON CONFLICT DO NOTHING')
              .run(world, id)
          else this.db.prepare('DELETE FROM world_lorebooks WHERE book_id=?').run(id)
          return
        }
        if (!this.db.prepare('SELECT 1 FROM chats WHERE world_id=? AND id=?').get(world, chat))
          throw new DomainError('CHAT_NOT_FOUND')
        if (enabled)
          this.db
            .prepare('INSERT INTO lorebook_links(world_id,chat_id,book_id) VALUES(?,?,?) ON CONFLICT DO NOTHING')
            .run(world, chat, id)
        else this.db.prepare('DELETE FROM lorebook_links WHERE chat_id=? AND book_id=?').run(chat, id)
      },
      true,
    )
  }

  reset(world: number, id: string, revision: number, chat?: number) {
    return this.modify(world, id, revision, chat, ({ owner, info }) => {
      if (info.scope === 'base') throw new Conflict('BOOK_NEEDS_SCOPE')
      // Removing a world-only entry also removes chat overrides that have lost their source.
      if (owner === null)
        this.db
          .prepare(`DELETE FROM lorebook_overrides WHERE book_id=? AND chat_id IS NOT NULL
        AND entry_id IN (SELECT entry_id FROM lorebook_overrides WHERE book_id=? AND chat_id IS NULL AND kind='add')`)
          .run(id, id)
      this.db.prepare('DELETE FROM lorebook_overrides WHERE book_id=? AND chat_id IS ?').run(id, owner)
    })
  }

  rename(world: number, id: string, revision: number, data: z.infer<typeof bookDetails>, chat?: number) {
    return this.modify(world, id, revision, chat, (view, time) => {
      if (view.info.scope === 'base') {
        this.db.prepare('UPDATE lorebooks SET name=?,description=? WHERE id=?').run(data.name, data.description, id)
      } else this.write(world, view, '', 'edit', diff(view.parent, { ...data, cardBudget: view.info.cardBudget }), time)
    })
  }

  setCardBudget(world: number, id: string, revision: number, budget: number | null, chat?: number) {
    return this.modify(world, id, revision, chat, (view, time) => {
      const { name, description, cardId, scope } = view.info
      if (!cardId) throw new DomainError('NO_EMBEDDED_BOOK')
      if (scope === 'base') {
        this.db
          .prepare(`UPDATE lorebooks SET metadata=CASE WHEN ? IS NULL
          THEN json_remove(metadata,'$.token_budget') ELSE json_set(metadata,'$.token_budget',?) END WHERE id=?`)
          .run(budget, budget, id)
      } else this.write(world, view, '', 'edit', diff(view.parent, { name, description, cardBudget: budget }), time)
    })
  }

  remove(world: number, id: string, revision: number) {
    transaction(this.db, () => {
      const { info } = bookView(this.db, world, id, undefined, revision)
      if (info.worldLinked || info.links) throw new Conflict('BOOK_IN_USE')
      if (info.actors.length || info.personas.length) throw new Conflict('BOOK_HAS_CHARACTERS')
      this.db.prepare('DELETE FROM lorebooks WHERE id=?').run(id)
      this.lore.bookChanged(world, id)
    })
  }

  private metadata(world: number, info: View['info']) {
    const row = this.db.prepare('SELECT metadata FROM lorebooks WHERE id=?').get(info.id)!
    const metadata = JSON.parse(String(row.metadata)) as Omit<BookMeta, 'name' | 'description'>
    if (info.cardId) {
      metadata.token_budget = info.cardBudget ?? undefined
      metadata.bindings = this.lore.cardFilters(world, info.cardId).bindings
    }
    return metadata
  }

  private *sources(world: number, id: string, chat?: number): Generator<BookSource> {
    const rows = this.db
      .prepare(`${bookEntries} SELECT definition,original,uid FROM resolved ORDER BY depth,seq`)
      .iterate({ world, book: id, chat: chat ?? null })
    for (const row of rows) {
      yield {
        uid: Number(row.uid),
        entry: entrySchema.parse(JSON.parse(String(row.definition))),
        original: row.original ? JSON.parse(String(row.original)) : undefined,
      }
    }
  }

  private writeExport<T>(
    encode: (meta: BookMeta, entries: Iterable<BookSource>, report: BookReport) => T,
    world: number,
    id: string,
    chat?: number,
  ) {
    const { info } = bookView(this.db, world, id, chat)
    const meta = { ...this.metadata(world, info), name: info.name, description: info.description }
    const report: BookReport = { issues: [], notices: new Set() }
    if (info.actors.length && !info.worldLinked && !info.linked) report.notices.add('actor')
    if (info.personas.length) report.notices.add('persona')
    const book = encode(meta, this.sources(world, id, chat), report)
    return {
      book,
      stamp: exportStamp(world, chat, info),
      skipped: report.issues.length + info.unmapped,
      unmapped: info.unmapped,
      issues: report.issues,
      notices: [...report.notices],
    }
  }

  export(world: number, id: string, chat?: number) {
    return this.writeExport(encodeBook, world, id, chat)
  }

  exportWorldInfo(world: number, id: string, chat?: number) {
    return this.writeExport(encodeWorldInfo, world, id, chat)
  }

  serialize(world: number, id: string, chat: number | undefined, format: BookFormat) {
    return JSON.stringify(
      format === 'world-info' ? this.exportWorldInfo(world, id, chat) : this.export(world, id, chat),
    )
  }

  checkExport(world: number, id: string, chat: number | undefined, expected?: string) {
    if (chat !== undefined && !this.db.prepare('SELECT 1 FROM chats WHERE id=? AND world_id=?').get(chat, world))
      throw new Conflict('BOOK_CONFLICT')
    const stamp = exportStamp(world, chat, bookView(this.db, world, id, chat).info)
    if (expected !== undefined && stamp !== expected) throw new Conflict('BOOK_CONFLICT')
    return stamp
  }

  async download(world: number, id: string, chat: number | undefined, format: BookFormat, signal: AbortSignal) {
    signal.throwIfAborted()
    const file = this.db.location()
    // 用索引探测规模，避免为小书启动线程，也避免在请求线程合并或排序大段正文。
    const large =
      file &&
      this.db
        .prepare(`SELECT 1 FROM book_entries WHERE book_id=?
      UNION ALL SELECT 1 FROM lorebook_overrides WHERE book_id=? AND (chat_id IS NULL OR chat_id IS ?)
      LIMIT 1 OFFSET 127`)
        .get(id, id, chat ?? null)
    if (!file || !large) return this.serialize(world, id, chat, format)
    const stamp = this.checkExport(world, id, chat)
    const body = await downloads.submit({ file, world, id, chat, format }, signal)
    // 若导出过程中可见范围或覆写变化，拒绝发布旧文件。
    this.checkExport(world, id, chat, stamp)
    return body
  }

  publicPage(world: number, book: string, chat: number, offset: number) {
    const { info } = bookView(this.db, world, book, chat)
    if (!info.linked && !info.worldLinked) throw new DomainError('BOOK_NOT_FOUND')
    const rows = this.db
      .prepare(`${bookEntries}
      SELECT id,definition,uid FROM resolved
      WHERE json_extract(definition,'$.personaId') IS NULL
        AND coalesce(json_array_length(definition,'$.visibility'),0)=0
        AND coalesce(json_array_length(definition,'$.characterIds'),0)=0
      ORDER BY depth,seq LIMIT 33 OFFSET $offset`)
      .all({ world, book, chat, offset })
    return {
      revision: info.revision,
      more: rows.length > 32,
      entries: rows.slice(0, 32).map((row) => {
        const entry = entrySchema.parse(JSON.parse(String(row.definition)))
        return { id: String(row.id), uid: Number(row.uid), ...entry }
      }),
    }
  }

  page(world: number, id: string, query: string, offset: number, limit: number, chat?: number) {
    const { info } = bookView(this.db, world, id, chat)
    // Only full-text search needs all merged bodies. Page by ID first to avoid reading text from previous pages.
    const search = `WHERE instr(lower(json_extract(definition,'$.title')||' '||
      json_extract(definition,'$.content')||' '||json_extract(definition,'$.keys')||' '||
      json_extract(definition,'$.secondary')),lower($query))>0`
    const rows = this.db
      .prepare(`${query ? bookEntries : pageEntries}
      SELECT id,updated_at AS updatedAt,json_extract(definition,'$.title') AS title,
      json_extract(definition,'$.enabled') AS enabled,json_extract(definition,'$.priority') AS priority,
      substr(json_extract(definition,'$.content'),1,96) AS preview
      FROM resolved ${query ? search : ''} ORDER BY depth,seq ${query ? 'LIMIT $limit OFFSET $offset' : ''}`)
      .all({ world, book: id, chat: chat ?? null, ...(query && { query }), limit: limit + 1, offset })
    return {
      info,
      more: rows.length > limit,
      entries: rows.slice(0, limit).map((row) => ({
        id: String(row.id),
        title: String(row.title),
        enabled: !!row.enabled,
        preview: String(row.preview),
        priority: Number(row.priority),
        updatedAt: Number(row.updatedAt),
      })),
    }
  }

  private row(world: number, book: string, id: string, chat?: number) {
    const row = this.db
      .prepare(`${bookEntries} SELECT source,parent,definition,required_visibility FROM resolved WHERE id=$id`)
      .get({ world, book, chat: chat ?? null, id })
    if (!row) throw new DomainError('BOOK_NOT_FOUND')
    return row
  }
  entry(world: number, book: string, id: string, chat?: number) {
    const { info } = bookView(this.db, world, book, chat)
    const row = this.row(world, book, id, chat)
    return {
      revision: info.revision,
      entry: entrySchema.parse(JSON.parse(String(row.definition))),
      mapped: row.required_visibility !== null,
    }
  }
  change(world: number, book: string, revision: number, id: string | undefined, entry?: LoreEntry, chat?: number) {
    return this.modify(world, book, revision, chat, (view, time) => {
      if (!id && entry && view.info.scope === 'base') {
        this.insertEntries(world, book, [{ entry }], 'append')
        return
      }
      // Imported rules belong to the card mapping. Neither a toggle nor a scope override may detach them.
      if (
        id &&
        entry &&
        this.db.prepare('SELECT 1 FROM card_entry_filters WHERE entry_id=? AND book_id=?').get(id, book)
      ) {
        const current = this.row(world, book, id, chat)
        if (JSON.stringify(entry.visibility) !== current.required_visibility)
          throw new DomainError('INVALID_LORE_MAPPING')
        entry = { ...entry, visibility: undefined }
      }
      const definition = entry ? this.lore.encode(world, entry) : undefined
      if (view.info.scope === 'base') {
        if (!id) throw new DomainError('BOOK_NOT_FOUND')
        const result = definition
          ? this.db
              .prepare('UPDATE book_entries SET definition=?,updated_at=? WHERE book_id=? AND id=?')
              .run(definition, time, book, id)
          : this.db.prepare('DELETE FROM book_entries WHERE book_id=? AND id=?').run(book, id)
        if (!result.changes) throw new Conflict('BOOK_CONFLICT')
        if (!entry) this.forgetEntry(book, id)
        return
      }
      const row = id ? this.row(world, book, id, chat) : undefined
      const parent = view.owner === null ? row?.source : row?.parent
      this.changeOverride(world, view, id, parent, definition, time)
    })
  }
  private changeOverride(
    world: number,
    view: View,
    id: string | undefined,
    parent: unknown,
    definition: string | undefined,
    time: number,
  ) {
    if (!id) {
      if (!definition) throw new DomainError('BOOK_NOT_FOUND')
      this.write(world, view, randomUUID(), 'add', JSON.parse(definition), time)
    } else if (!definition) {
      if (parent === null) this.forgetEntry(view.info.id, id, view.owner)
      else this.write(world, view, id, 'hide', {}, time)
    } else {
      const value = JSON.parse(definition)
      if (parent === null) this.write(world, view, id, 'add', value, time)
      else this.write(world, view, id, 'edit', diff(JSON.parse(String(parent)), value), time)
    }
  }
  // Resolve all requested IDs in one pass. Only explicitly addressed public rows can change.
  publicChanges(
    world: number,
    chat: number,
    plugin: string,
    book: string,
    revision: number,
    changes: readonly { entry?: string; value?: Partial<LoreEntry> }[],
  ) {
    return this.modify(world, book, revision, chat, (view, time) => {
      if (view.owner !== chat) throw new DomainError('PLUGIN_DATA_INVALID')
      const ids = changes.flatMap((c) => (c.entry ? [c.entry] : []))
      if (new Set(ids).size !== ids.length) throw new DomainError('PLUGIN_DATA_INVALID')
      const rows = new Map(
        ids.length
          ? this.db
              .prepare(`${bookEntries}
        SELECT id,parent,definition,required_visibility FROM resolved WHERE id IN (SELECT value FROM json_each($ids))`)
              .all({ world, book, chat, ids: JSON.stringify(ids) })
              .map((row) => [String(row.id), row])
          : [],
      )
      if (rows.size !== ids.length) throw new DomainError('PLUGIN_DATA_INVALID')
      for (const { entry: id, value } of changes) {
        const row = id ? rows.get(id) : undefined
        const before = row && entrySchema.parse(JSON.parse(String(row.definition)))
        if (before && (!publicEntry(before) || row!.required_visibility !== null))
          throw new DomainError('PLUGIN_DATA_INVALID')
        const next = value && entrySchema.parse({ ...before, ...value })
        if (next && !publicEntry(next)) throw new DomainError('PLUGIN_DATA_INVALID')
        if (!next && !id) throw new DomainError('PLUGIN_DATA_INVALID')
        this.changeOverride(world, view, id, row?.parent, next ? this.lore.encode(world, next) : undefined, time)
      }
      this.db
        .prepare(
          'UPDATE plugin_book_owners SET revision=revision+1 WHERE book_id=? AND chat_id=? AND plugin=? AND revision=?',
        )
        .run(book, chat, plugin, revision)
    })
  }

  createPublic(world: number, chat: number, plugin: string, name: string, entries: Partial<LoreEntry>[]) {
    return transaction(this.db, () => {
      const { id } = this.create(world, { name })
      const linked = this.link(world, id, 1, chat, true)
      this.db.prepare('INSERT INTO plugin_book_owners VALUES(?,?,?,?)').run(id, chat, plugin, linked.revision)
      return entries.length
        ? this.publicChanges(
            world,
            chat,
            plugin,
            id,
            linked.revision,
            entries.map((value) => ({ value })),
          )
        : linked
    })
  }

  removePublic(world: number, chat: number, plugin: string, id: string, revision: number) {
    transaction(this.db, () => {
      const { info } = bookView(this.db, world, id, chat, revision)
      if (
        !info.linked ||
        info.links !== 1 ||
        info.worldLinked ||
        info.cardId ||
        info.actors.length ||
        info.personas.length ||
        !this.db
          .prepare('SELECT 1 FROM plugin_book_owners WHERE book_id=? AND chat_id=? AND plugin=? AND revision=?')
          .get(id, chat, plugin, revision)
      )
        throw new DomainError('PLUGIN_ACCESS_DENIED')
      const unlinked = this.link(world, id, revision, chat, false)
      this.remove(world, id, unlinked.revision)
    })
  }
  private forgetEntry(book: string, id: string, owner: number | null = null) {
    this.db
      .prepare('DELETE FROM lorebook_overrides WHERE book_id=? AND entry_id=? AND (? IS NULL OR chat_id=?)')
      .run(book, id, owner, owner)
  }
}
