import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import {
  bookData,
  externalFilter,
  filterItem,
  filterKey,
  type Mappings,
  mappings,
  maxEffectDuration,
  maxEntryLength,
} from '../../shared/lorebook.ts'
import type { BookActivation } from '../../shared/prompt-channel.ts'
import type { ChatCursor } from '../chats/store.ts'
import type { HookBus } from '../hooks/bus.ts'
import { Conflict, DomainError } from '../i18n/index.ts'
import { promptRole } from '../prompt/preset.ts'
import { finish } from '../prompt/work.ts'
import { transaction } from '../storage/database.ts'
import { DEFAULT_WORLD_ID } from '../worlds/world.ts'
import { activePersona, promptEntries } from './book-view.ts'
import type { LoreVectorIndex } from './vectors.ts'

const words = z
  .array(z.string().trim().max(2048))
  .max(100)
  .transform((items) => items.filter(Boolean))
export const positions = [
  'before',
  'after',
  'noteBefore',
  'noteAfter',
  'depth',
  'exampleBefore',
  'exampleAfter',
  'outlet',
] as const
export const logics = ['any', 'notAll', 'none', 'all'] as const
export const roles = ['system', 'user', 'assistant'] as const
const duration = z.number().int().min(0).max(maxEffectDuration).default(0)
export const entrySchema = z.strictObject({
  title: z.string().trim().max(120).default(''),
  keys: words.default([]),
  secondary: words.default([]),
  content: z.string().trim().min(1).max(maxEntryLength),
  constant: z.boolean().default(false),
  enabled: z.boolean().default(true),
  personaId: z.string().min(1).max(128).optional(),
  visibility: z.array(filterItem).max(100).optional(),
  characterIds: z.array(z.string().min(1).max(128)).max(100).default([]),
  priority: z.number().int().min(-1000000).max(1000000).default(100),
  insertionOrder: z.number().int().min(-1000000).max(1000000).optional(),
  useRegex: z.boolean().optional(),
  caseSensitive: z.boolean().nullish(),
  matchWholeWords: z.boolean().nullish(),
  group: z.string().trim().max(1000).default(''),
  groupWeight: z.number().min(0).max(1000000).default(100),
  groupOverride: z.boolean().default(false),
  useGroupScoring: z.boolean().nullish(),
  ignoreBudget: z.boolean().default(false),
  triggers: z.array(z.string().min(1).max(64)).max(32).default([]),
  outletName: z.string().trim().max(128).default(''),
  vectorized: z.boolean().default(false),
  matchPersonaDescription: z.boolean().default(false),
  matchCharacterDescription: z.boolean().default(false),
  matchCharacterPersonality: z.boolean().default(false),
  matchCharacterDepthPrompt: z.boolean().default(false),
  matchScenario: z.boolean().default(false),
  matchCreatorNotes: z.boolean().default(false),
  position: z.enum(positions).default('before'),
  depth: z.number().int().min(0).max(1000).default(4),
  role: promptRole.default('system'),
  logic: z.enum(logics).default('any'),
  probability: z.number().min(0).max(100).default(100),
  scanDepth: z.number().int().min(0).max(1000).optional(),
  excludeRecursion: z.boolean().default(false),
  preventRecursion: z.boolean().default(false),
  delayUntilRecursion: z.number().int().nonnegative().default(0),
  sticky: duration,
  cooldown: duration,
  delay: duration,
})
export type LoreEntry = z.infer<typeof entrySchema>
export const publicEntry = (e: LoreEntry) => !e.personaId && !e.characterIds.length && !e.visibility?.length
export interface StoredEntry extends LoreEntry {
  publicReference?: Readonly<BookActivation>
  bookActors?: readonly string[]
  bookPersona?: string
  bookBudget?: Readonly<{ id: string; tokens: number }>
  id: string
  worldId: number
  chatId: number | null
  updatedAt: number
}

const bookSchema = z.object({
  entries: z.union([z.array(z.unknown()), z.record(z.string(), z.unknown())]),
  scan_depth: z.number().int().nonnegative().optional(),
  recursive_scanning: z.boolean().optional(),
})
const foreignEntry = z.looseObject({
  name: z.string().optional(),
  comment: z.string().optional(),
  key: words.optional(),
  keys: words.optional(),
  secondary_keys: words.optional(),
  keysecondary: words.optional(),
  content: z.string(),
  constant: z.boolean().optional(),
  enabled: z.boolean().optional(),
  disable: z.boolean().optional(),
  priority: z.number().optional(),
  insertion_order: z.number().optional(),
  order: z.number().optional(),
  use_regex: z.boolean().optional(),
  case_sensitive: z.boolean().nullish(),
  caseSensitive: z.boolean().nullable().optional(),
  selective: z.boolean().optional(),
  position: z.union([z.number(), z.string()]).optional(),
  extensions: z.record(z.string(), z.unknown()).nullish(),
})

export function restricted(data: Record<string, unknown> | null | undefined) {
  return !!data && externalFilter(data)?.length !== 0
}

export function mappingIndex(values: Mappings) {
  const index = new Map(values.map((item) => [filterKey(item.type, item.source), item.target]))
  if (index.size !== values.length) throw new DomainError('INVALID_LORE_MAPPING')
  return index
}

// Read standalone and embedded lorebooks. Accept declarative fields only and ignore scripts.
export function readBook(raw: unknown, mappings?: 'defer' | (() => ReadonlyMap<string, string>)) {
  const source = bookData(raw)
  if (source && restricted(source)) return []
  const result = bookSchema.safeParse(source)
  if (!result.success) return []
  const { scan_depth, recursive_scanning } = result.data
  const entries: LoreEntry[] = []
  for (const item of Object.values(result.data.entries)) {
    const parsed = foreignEntry.safeParse(item)
    if (!parsed.success) continue
    const data = parsed.data
    const extra: Record<string, unknown> = { ...data, ...data.extensions }
    const filter = externalFilter(data)
    if (!filter) continue
    const targets = filter.length && mappings !== 'defer' ? mappings?.() : undefined
    if (mappings !== 'defer' && filter.some((item) => !targets?.has(filterKey(item.type, item.name)))) continue
    const visibility = filter.length
      ? filter.map((item) => ({ ...item, name: targets?.get(filterKey(item.type, item.name)) ?? item.name }))
      : undefined
    const embedded = data.keys !== undefined || data.insertion_order !== undefined
    const pos = extra.position ?? data.position ?? (embedded ? 'after_char' : 'before_char')
    const position =
      typeof pos === 'number' ? positions[pos] : pos === 'before_char' ? 'before' : pos === 'after_char' ? 'after' : pos
    if (pos != null && !position) continue
    const role = typeof extra.role === 'number' ? roles[extra.role] : extra.role
    const delay = extra.delay_until_recursion ?? extra.delayUntilRecursion
    const depth = extra.scan_depth ?? extra.scanDepth ?? scan_depth
    const entry = entrySchema.safeParse({
      ...(visibility && { visibility }),
      position,
      role: role ?? undefined,
      depth: extra.depth ?? undefined,
      logic: typeof extra.selectiveLogic === 'number' ? logics[extra.selectiveLogic] : undefined,
      probability: extra.useProbability === false ? 100 : (extra.probability ?? undefined),
      scanDepth: typeof depth === 'number' ? Math.min(1000, depth) : undefined,
      excludeRecursion: recursive_scanning === false || (extra.exclude_recursion ?? extra.excludeRecursion ?? false),
      preventRecursion: recursive_scanning === false || (extra.prevent_recursion ?? extra.preventRecursion ?? false),
      delayUntilRecursion: typeof delay === 'boolean' ? Number(delay) : (delay ?? undefined),
      sticky: extra.sticky ?? undefined,
      cooldown: extra.cooldown ?? undefined,
      delay: extra.delay ?? undefined,
      title: data.name || data.comment,
      keys: data.keys ?? data.key,
      content: data.content,
      useRegex: data.use_regex,
      secondary: !data.use_regex && (data.selective ?? !embedded) ? (data.secondary_keys ?? data.keysecondary) : [],
      constant: data.constant,
      enabled: data.enabled ?? !data.disable,
      priority: data.priority ?? data.insertion_order ?? data.order,
      insertionOrder: data.insertion_order ?? data.order,
      caseSensitive: extra.case_sensitive ?? data.case_sensitive ?? extra.caseSensitive,
      matchWholeWords: extra.match_whole_words ?? extra.matchWholeWords,
      group: extra.group ?? undefined,
      groupOverride: extra.group_override ?? extra.groupOverride ?? undefined,
      groupWeight: extra.group_weight ?? extra.groupWeight ?? undefined,
      useGroupScoring: extra.use_group_scoring ?? extra.useGroupScoring,
      ignoreBudget: extra.ignore_budget ?? extra.ignoreBudget ?? undefined,
      triggers: extra.triggers ?? undefined,
      outletName: extra.outlet_name ?? extra.outletName ?? undefined,
      vectorized: extra.vectorized ?? undefined,
      matchPersonaDescription: extra.match_persona_description ?? extra.matchPersonaDescription,
      matchCharacterDescription: extra.match_character_description ?? extra.matchCharacterDescription,
      matchCharacterPersonality: extra.match_character_personality ?? extra.matchCharacterPersonality,
      matchCharacterDepthPrompt: extra.match_character_depth_prompt ?? extra.matchCharacterDepthPrompt,
      matchScenario: extra.match_scenario ?? extra.matchScenario,
      matchCreatorNotes: extra.match_creator_notes ?? extra.matchCreatorNotes,
    })
    if (entry.success) entries.push(entry.data)
  }
  return entries
}

export { matchLore } from './activation.ts'

// Stores sharing a connection must invalidate the same cache on write.
const lastRead = new WeakMap<
  DatabaseSync,
  { worldId: number; chatId?: number; actors: string; persona: string | null; version: number; entries: StoredEntry[] }
>()

export class LoreStore {
  vectors?: LoreVectorIndex
  private db: DatabaseSync
  private readonly hooks?: HookBus

  constructor(db: DatabaseSync, hooks?: HookBus) {
    this.db = db
    this.hooks = hooks
  }

  list(worldId: number, chat?: ChatCursor): StoredEntry[] {
    if (chat && chat.worldId !== worldId) throw new DomainError('CHAT_WORLD_MISMATCH')
    return finish(this.read(worldId, chat)).sort((a, b) => b.updatedAt - a.updatedAt)
  }

  private *read(worldId: number, chat?: ChatCursor, actors?: string): Generator<undefined, StoredEntry[]> {
    const rows = this.db
      .prepare(`SELECT * FROM lore WHERE world_id=? AND (chat_id IS NULL OR chat_id=?)
      ORDER BY rowid`)
      .all(worldId, chat?.id ?? null)
    if (actors !== undefined && chat) {
      const linked = this.db.prepare(promptEntries).iterate({ world: worldId, chat: chat.id, actors })
      const offset = rows.length
      for (const row of linked) rows[offset + Number(row.ordinal) - 1] = row
    }
    // Finish both queries before yielding. No cursor or transaction may span a scheduling boundary.
    const entries: StoredEntry[] = []
    if (rows.length) yield
    for (const row of rows) {
      const entry: StoredEntry = {
        id: String(row.id),
        worldId,
        chatId: row.chat_id === null ? null : Number(row.chat_id),
        updatedAt: Number(row.updated_at),
        ...(typeof row.card_budget === 'number' && {
          bookBudget: Object.freeze({ id: String(row.book_id), tokens: row.card_budget }),
        }),
        ...(row.actors && { bookActors: JSON.parse(String(row.actors)) as string[] }),
        ...(row.persona && { bookPersona: String(row.persona) }),
        ...entrySchema.parse(JSON.parse(String(row.definition))),
      }
      if (actors !== undefined) {
        // 只在缓存载入时构造公开标识，复用到多轮和多个发言人。独享书和限制条目不对脚本暴露。
        if (!entry.bookActors && !entry.bookPersona && publicEntry(entry)) {
          const position = entry.position
          entry.publicReference = Object.freeze(
            row.book_id
              ? {
                  bookId: String(row.book_id),
                  bookName: String(row.book_name),
                  entryId: entry.id,
                  uid: Number(row.uid),
                  position,
                }
              : { position },
          )
        }
        for (const value of Object.values(entry)) if (Array.isArray(value)) Object.freeze(value)
        Object.freeze(entry)
      }
      entries.push(entry)
      if (entries.length % 16 === 0) yield
    }
    return entries
  }

  // Cache the last chat's validated entries. SQLite changes data_version when another connection commits.
  // Uncommitted rows must never enter the cache.
  forPrompt(worldId: number, chat?: ChatCursor, speakers: string[] = []) {
    return finish(this.promptSteps(worldId, chat, speakers))
  }

  *promptSteps(worldId: number, chat?: ChatCursor, speakers: string[] = []) {
    const actors = JSON.stringify(speakers)
    if (chat && chat.worldId !== worldId) throw new DomainError('CHAT_WORLD_MISMATCH')
    if (this.db.isTransaction) return finish(this.read(worldId, chat, actors))
    // 切换人设可能改变书目，即使发言人没变也需重新判断。
    const state = this.db
      .prepare(`SELECT data_version,${activePersona} AS persona FROM pragma_data_version`)
      .get({ chat: chat?.id ?? null })!
    const version = Number(state.data_version)
    const persona = state.persona === null ? null : String(state.persona)
    const cache = lastRead.get(this.db)
    if (
      cache &&
      cache.worldId === worldId &&
      cache.chatId === chat?.id &&
      cache.version === version &&
      cache.persona === persona &&
      cache.actors === actors
    )
      return cache.entries
    const changes = this.db.prepare('SELECT total_changes() AS n')
    const start = changes.get()?.n
    const entries = yield* this.read(worldId, chat, actors)
    Object.freeze(entries)
    // A local write can invalidate the cache while this snapshot is being decoded.
    if (changes.get()?.n === start)
      lastRead.set(this.db, { worldId, chatId: chat?.id, actors, persona, version, entries })
    return entries
  }

  private readonly bookRevisions = new Map<number, number>()
  bookRevision(worldId: number) {
    return this.bookRevisions.get(worldId) ?? 0
  }

  // Limit character references to the current world. In the default tavern, entries belong to a single chat.
  bookChanged(worldId: number, bookId: string, chatId: number | null = null) {
    lastRead.delete(this.db)
    this.bookRevisions.set(worldId, this.bookRevision(worldId) + 1)
    this.hooks?.emit('lorebook.changed', { worldId, chatId, bookId })
  }

  cardFilters(world: number, actor: string) {
    const row = this.db
      .prepare('SELECT revision,bindings FROM card_book_filters WHERE world_id=? AND character_id=?')
      .get(world, actor)
    return {
      revision: Number(row?.revision ?? 0),
      bindings: row ? mappings.parse(JSON.parse(String(row.bindings))) : [],
    }
  }

  setCardFilters(world: number, actor: string, revision: number, bindings: Mappings) {
    return transaction(this.db, () => {
      if (this.cardFilters(world, actor).revision !== revision) throw new Conflict('BOOK_CONFLICT')
      this.db
        .prepare(`INSERT INTO card_book_filters VALUES(?,?,?,1)
      ON CONFLICT(world_id,character_id) DO UPDATE SET bindings=excluded.bindings, revision=revision+1`)
        .run(world, actor, JSON.stringify(bindings))
      this.hooks?.emit('lore.changed', { worldId: world, chatId: null, change: 'updated', entryId: actor })
      return this.cardFilters(world, actor)
    })
  }

  encode(worldId: number, raw: z.input<typeof entrySchema>) {
    const entry = entrySchema.parse(raw)
    const ids = [...entry.characterIds]
    if (entry.personaId) ids.push(entry.personaId)
    for (const rule of entry.visibility ?? []) if (rule.type !== 'tag') ids.push(rule.name)
    for (const id of ids) {
      const member =
        worldId === DEFAULT_WORLD_ID
          ? this.db.prepare('SELECT 1 FROM characters WHERE id=?').get(id)
          : this.db.prepare('SELECT 1 FROM world_characters WHERE world_id=? AND character_id=?').get(worldId, id)
      if (!member) throw new DomainError('CHARACTER_WORLD_MISMATCH')
    }
    return JSON.stringify(entry)
  }

  add(worldId: number, entries: z.input<typeof entrySchema>[], chat?: ChatCursor) {
    if (chat && chat.worldId !== worldId) throw new DomainError('CHAT_WORLD_MISMATCH')
    if (!chat && worldId === DEFAULT_WORLD_ID) throw new DomainError('CHAT_LORE_REQUIRED')
    if (!entries.length) throw new DomainError('EMPTY_LOREBOOK')
    const rows = entries.map((entry) => this.encode(worldId, entry))
    return transaction(this.db, () => {
      const insert = this.db.prepare('INSERT INTO lore VALUES(?,?,?,?,?)')
      const chatId = chat?.id ?? null
      const entryId = rows.length === 1 ? randomUUID() : null
      for (const row of rows) insert.run(entryId ?? randomUUID(), worldId, chatId, row, Date.now())
      lastRead.delete(this.db)
      // One notification per batch keeps large imports independent of the number of observers.
      this.hooks?.emit('lore.changed', { worldId, chatId, change: 'created', entryId, count: rows.length })
      return rows.length
    })
  }

  change(worldId: number, id: string, expected: number, next?: LoreEntry) {
    const result = next
      ? this.db
          .prepare(
            'UPDATE lore SET definition=?, updated_at=max(updated_at+1,?) WHERE world_id=? AND id=? AND updated_at=? RETURNING chat_id',
          )
          .get(this.encode(worldId, next), Date.now(), worldId, id, expected)
      : this.db
          .prepare('DELETE FROM lore WHERE world_id=? AND id=? AND updated_at=? RETURNING chat_id')
          .get(worldId, id, expected)
    lastRead.delete(this.db)
    if (!result) throw new Conflict('LORE_ENTRY_CONFLICT')
    this.hooks?.emit('lore.changed', {
      worldId,
      chatId: result.chat_id === null ? null : Number(result.chat_id),
      entryId: id,
      change: next ? 'updated' : 'deleted',
    })
  }
}
