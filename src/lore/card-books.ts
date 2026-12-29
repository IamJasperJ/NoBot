import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { type FilterItem, filterKey, type Mappings } from '../../shared/lorebook.ts'
import { type Character, characterBook } from '../characters/character.ts'
import { transaction } from '../storage/database.ts'
import { DEFAULT_WORLD_ID } from '../worlds/world.ts'
import type { BookLibrary } from './books.ts'
import { type LoreStore, mappingIndex } from './store.ts'

type Card = Pick<Character, 'id' | 'name' | 'characterBook'>

// A card is an import source. Only the resulting world-local book participates in generation.
export class CardBooks {
  private readonly db: DatabaseSync
  private readonly books: BookLibrary
  private readonly lore: LoreStore

  constructor(db: DatabaseSync, books: BookLibrary, lore: LoreStore) {
    this.db = db
    this.books = books
    this.lore = lore
  }

  // The partial index lets existing libraries find missing sources without reading every card body.
  initialize() {
    const missing = this.db.prepare(`WITH cards AS MATERIALIZED (
      SELECT id FROM characters WHERE json_type(definition,'$.characterBook')='object'
    ), members AS (
      SELECT $home AS world_id,id FROM cards
      UNION ALL SELECT w.world_id,w.character_id FROM cards c JOIN world_characters w ON w.character_id=c.id
    ) SELECT m.id,m.world_id FROM members m
      WHERE NOT EXISTS (SELECT 1 FROM card_lorebooks b WHERE b.world_id=m.world_id AND b.character_id=m.id)`)
    const rows = missing.all({ home: DEFAULT_WORLD_ID })
    if (!rows.length) return
    const read = this.db.prepare(
      "SELECT name,json_extract(definition,'$.characterBook') AS book FROM characters WHERE id=?",
    )
    transaction(this.db, () => {
      for (const row of rows) {
        const current = read.get(row.id!)
        if (!current?.book) continue
        const book = characterBook.parse(JSON.parse(String(current.book)))
        this.attach(Number(row.world_id), { id: String(row.id), name: String(current.name), characterBook: book })
      }
    })
  }

  importCounts(card: Card) {
    if (!card.characterBook) return
    const row = this.db
      .prepare('SELECT skipped FROM card_lorebooks WHERE world_id=? AND character_id=?')
      .get(DEFAULT_WORLD_ID, card.id)
    if (row) return { total: card.characterBook.entries.length, skipped: Number(row.skipped) }
  }

  replace(card: Card) {
    this.attach(DEFAULT_WORLD_ID, card)
    for (const row of this.db.prepare('SELECT world_id FROM world_characters WHERE character_id=?').all(card.id))
      this.attach(Number(row.world_id), card)
  }

  attach(world: number, card: Card) {
    const raw = card.characterBook
    const fingerprint = raw ? createHash('sha256').update(JSON.stringify(raw)).digest('hex') : null
    const prior = this.db
      .prepare('SELECT book_id,fingerprint FROM card_lorebooks WHERE world_id=? AND character_id=?')
      .get(world, card.id)
    if (prior?.fingerprint === fingerprint || (!prior && !raw)) return
    if (prior) {
      this.db.prepare('DELETE FROM card_lorebooks WHERE world_id=? AND character_id=?').run(world, card.id)
      this.db.prepare('DELETE FROM card_book_filters WHERE world_id=? AND character_id=?').run(world, card.id)
      if (prior.book_id) {
        const id = String(prior.book_id)
        this.db.prepare('DELETE FROM character_lorebooks WHERE book_id=? AND character_id=?').run(id, card.id)
        // Preserve edited or explicitly shared copies when a different card replaces the source.
        this.db.prepare('DELETE FROM lorebooks WHERE id=? AND revision=1').run(id)
        this.db.prepare('UPDATE lorebooks SET revision=revision+1 WHERE id=?').run(id)
        this.lore.bookChanged(world, id)
      }
    }
    if (!raw || !fingerprint) return
    const name = ((typeof raw.name === 'string' && raw.name.trim()) || card.name).slice(0, 120)
    const description = typeof raw.description === 'string' ? raw.description.slice(0, 40000) : ''
    const book = this.books.create(world, { name, description }, { ...raw, name, description }, 'defer')
    this.db
      .prepare('INSERT INTO card_lorebooks VALUES(?,?,?,?,?,?)')
      .run(world, card.id, book.id, fingerprint, raw.token_budget ?? null, book.skipped)
    this.db
      .prepare('INSERT INTO character_lorebooks(world_id,character_id,book_id) VALUES(?,?,?)')
      .run(world, card.id, book.id)
    const { bindings } = this.lore.cardFilters(world, card.id)
    if (bindings.length) this.resolve(book.id, bindings)
  }

  setFilters(world: number, actor: string, revision: number, bindings: Mappings) {
    return transaction(this.db, () => {
      const result = this.lore.setCardFilters(world, actor, revision, bindings)
      const row = this.db
        .prepare('SELECT book_id FROM card_lorebooks WHERE world_id=? AND character_id=?')
        .get(world, actor)
      if (row?.book_id) {
        const id = String(row.book_id)
        this.resolve(id, bindings)
        this.db
          .prepare('UPDATE lorebooks SET revision=revision+1,updated_at=max(updated_at+1,?) WHERE id=?')
          .run(Date.now(), id)
        this.lore.bookChanged(world, id)
      }
      return result
    })
  }

  private resolve(book: string, bindings: Mappings) {
    const index = mappingIndex(bindings)
    const update = this.db.prepare('UPDATE card_entry_filters SET visibility=? WHERE entry_id=?')
    const restricted = this.db.prepare(`SELECT entry_id,rules FROM card_entry_filters WHERE book_id=?`)
    for (const row of restricted.all(book)) {
      const rules = JSON.parse(String(row.rules)) as FilterItem[]
      const resolved = rules.map((rule) => ({ ...rule, name: index.get(filterKey(rule.type, rule.name)) }))
      update.run(resolved.every((rule) => rule.name) ? JSON.stringify(resolved) : null, row.entry_id!)
    }
  }
}
