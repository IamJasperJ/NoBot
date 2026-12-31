import { type FilterItem, filterSources, mappings } from '../../../shared/lorebook.ts'
import { DomainError } from '../../i18n/index.ts'
import type { TavernContext } from './context.ts'

type Actor = { id: string; main: string; extra: string[]; filters: FilterItem[] }

export class CatalogLinks {
  // Only identities created by this run receive new bindings. Duplicates keep their local edits.
  readonly actors = new Map<string, Actor>()
  readonly personaBooks = new Map<string, string>()
  readonly actorPersonas = new Map<string, string[]>()
  readonly tags = new Map<string, string>()

  importBooks(ctx: TavernContext) {
    const { db, store, worldId } = ctx
    // Tavern filters identify characters by filename stem, personas by avatar and tags by ID.
    // Never grant access on the basis of an ambiguous stem or matching display name.
    const stems = new Map<string, string | null>()
    for (const [filename, { id }] of ctx.characters) {
      const name = filename.replace(/\.[^.]+$/, '')
      stems.set(name, stems.has(name) ? null : id)
    }
    const resolve = (filters: FilterItem[]) =>
      mappings.parse(
        filters.slice(0, 1000).flatMap(({ type, name }) => {
          const key = name.normalize('NFC')
          const target =
            type === 'tag' ? this.tags.get(key) : type === 'persona' ? ctx.personas.get(key)?.id : stems.get(key)
          return target ? [{ type, source: name, target }] : []
        }),
      )
    const names = new Set(
      db
        .prepare(
          'SELECT name FROM lorebooks WHERE world_id=? AND NOT EXISTS (SELECT 1 FROM card_lorebooks WHERE book_id=lorebooks.id)',
        )
        .all(worldId)
        .map((row) => String(row.name)),
    )
    for (const path of ctx.files.keys()) {
      const name = /^worlds\/([^/]+)\.json$/i.exec(path)?.[1]
      if (!name) continue
      ctx.attempt('books', path, () => {
        const raw = ctx.json(path)
        const warnings: string[] = []
        const id = ctx.add(
          'books',
          path,
          name,
          () => {
            const book = store.books.create(worldId, { name }, raw, resolve(filterSources(raw)))
            if (book.skipped && !book.count) throw new DomainError('EMPTY_LOREBOOK')
            if (book.skipped)
              warnings.push(
                `${ctx.t('已跳过无效或无法匹配可见范围的条目', 'Invalid or unmapped entries skipped')} × ${book.skipped}`,
              )
            return book.id
          },
          { conflict: names.has(name), warnings },
        )
        if (id) {
          names.add(name)
          ctx.books.set(name, id)
        }
      })
    }

    const revision = db.prepare('SELECT revision FROM lorebooks WHERE world_id=? AND id=?')
    const ref = (id: string) => ({ id, revision: Number(revision.get(worldId, id)!.revision) })
    const attached = db.prepare('SELECT book_id FROM card_lorebooks WHERE world_id=? AND character_id=?')
    const missing = new Set<string>()
    for (const [filename, actor] of this.actors) {
      const filters = resolve(actor.filters)
      if (filters.length) store.cardBooks.setFilters(worldId, actor.id, 0, filters)
      if (filters.length < actor.filters.length)
        ctx.warn(
          `${filename} · ${ctx.t('未匹配的卡内世界书可见范围保持停用', 'Unmapped card book filters remain inactive')}`,
        )
      const books = new Set([actor.main, ...actor.extra])
      books.delete('')
      for (const name of books) {
        const id = ctx.books.get(name)
        if (!id) {
          missing.add(name)
          continue
        }
        // Tavern uses the edited standalone World Info file in preference to the card's snapshot.
        // Preserve the embedded source for export without injecting both copies in prompts.
        if (name === actor.main) {
          const original = attached.get(worldId, actor.id)?.book_id
          if (original)
            store.books.linkCharacter(worldId, String(original), ref(String(original)).revision, actor.id, false)
        }
        store.books.linkCharacter(worldId, id, ref(id).revision, actor.id, true)
      }
      const choices = this.actorPersonas.get(filename)?.flatMap((key) => ctx.personas.get(key)?.id ?? []) ?? []
      if (choices.length > 100) {
        ctx.warn(`${filename} · ${ctx.t('人设关联超出上限，未绑定', 'Too many linked personas. No binding created')}`)
        continue
      }
      if (choices.length === 1) store.personas.bind(worldId, actor.id, choices[0]!, 0)
      else if (choices.length > 1) store.personas.bind(worldId, actor.id, null, 0, choices)
    }
    for (const [persona, name] of this.personaBooks) {
      const id = ctx.books.get(name)
      if (id) store.books.linkPersona(worldId, persona, null, ref(id))
      else missing.add(name)
    }
    for (const name of missing) ctx.warn(`${ctx.t('未关联到独立世界书', 'No standalone book linked')} · ${name}`)
  }
}
