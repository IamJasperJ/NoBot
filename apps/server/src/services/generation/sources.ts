import type { ScanEntry } from '@nobot/core'
import { lorebookEntryDataSchema } from '@nobot/shared'
import { asc, eq, inArray } from 'drizzle-orm'
import { db, getSetting } from '../../db/client'
import { type ChatRow, characterLorebooks, chatLorebooks, lorebookEntries, lorebooks, personas } from '../../db/schema'
import { t } from '../../i18n'
import { SETTING_KEYS } from '../settings'

export function resolvePersona(chat: ChatRow) {
  const id = chat.personaId ?? getSetting<string>(SETTING_KEYS.defaultPersonaId)
  const row = id ? db.select().from(personas).where(eq(personas.id, id)).get() : undefined
  return row
    ? { id: row.id, name: row.name, description: row.description, lorebookId: row.lorebookId, sheet: row.sheet }
    : { id: null, name: t('旅人'), description: '', lorebookId: null, sheet: null }
}

/**
 * 收集挂载的世界书条目。同一本书挂在多处时按优先级只算一次：会话 > 人设 > 角色 > 全局。
 */
export function loadLore(chatId: string, characterIds: string[], personaLorebookId: string | null): ScanEntry[] {
  const sources = new Map<string, ScanEntry['source']>()
  const add = (ids: string[], source: ScanEntry['source']) => {
    for (const id of ids) if (!sources.has(id)) sources.set(id, source)
  }
  add(
    db
      .select({ id: chatLorebooks.lorebookId })
      .from(chatLorebooks)
      .where(eq(chatLorebooks.chatId, chatId))
      .all()
      .map((r) => r.id),
    'chat',
  )
  if (personaLorebookId) add([personaLorebookId], 'persona')
  if (characterIds.length > 0) {
    add(
      db
        .select({ id: characterLorebooks.lorebookId })
        .from(characterLorebooks)
        .where(inArray(characterLorebooks.characterId, characterIds))
        .orderBy(asc(characterLorebooks.position))
        .all()
        .map((r) => r.id),
      'character',
    )
  }
  add(
    db
      .select({ id: lorebooks.id })
      .from(lorebooks)
      .where(eq(lorebooks.isGlobal, true))
      .all()
      .map((r) => r.id),
    'global',
  )
  if (sources.size === 0) return []

  const books = db
    .select()
    .from(lorebooks)
    .where(inArray(lorebooks.id, [...sources.keys()]))
    .all()
  const names = new Map(books.map((b) => [b.id, b.name]))
  return db
    .select()
    .from(lorebookEntries)
    .where(inArray(lorebookEntries.lorebookId, [...sources.keys()]))
    .orderBy(asc(lorebookEntries.lorebookId), asc(lorebookEntries.sort))
    .all()
    .map((e) => ({
      ...lorebookEntryDataSchema.parse(e.data),
      id: e.id,
      lorebookId: e.lorebookId,
      lorebookName: names.get(e.lorebookId) ?? '',
      source: sources.get(e.lorebookId) ?? 'global',
    }))
}
