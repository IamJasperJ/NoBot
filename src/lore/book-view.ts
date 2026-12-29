import type { DatabaseSync } from 'node:sqlite'
import { Conflict, DomainError } from '../i18n/index.ts'

export const activePersona = "(SELECT character_id FROM chat_participants WHERE chat_id=$chat AND controller='human')"

// 一本书只解析一次。优先使用会话和世界覆写，再处理人设及角色来源，最后逐条校验可见性。
export const promptLayers = `WITH links AS (
    SELECT book_id, rowid AS world_position, NULL AS chat_position, NULL AS actor, NULL AS persona
      FROM world_lorebooks WHERE world_id=$world
    UNION ALL
    SELECT book_id, NULL, rowid, NULL, NULL FROM lorebook_links WHERE chat_id=$chat AND world_id=$world
    UNION ALL
    SELECT book_id, NULL, NULL, NULL, character_id FROM persona_lorebooks
      WHERE world_id=$world AND character_id=${activePersona}
    UNION ALL
    SELECT book_id, NULL, NULL, character_id, NULL FROM character_lorebooks
      WHERE world_id=$world AND character_id IN (SELECT value FROM json_each($actors))
  ), layers AS (
    SELECT book_id,
      CASE WHEN max(world_position) IS NOT NULL THEN book_id END AS world_book,
      CASE WHEN max(chat_position) IS NOT NULL THEN $chat END AS chat_id,
      coalesce(max(world_position), max(chat_position)) AS position,
      CASE WHEN count(world_position)+count(chat_position)=0 THEN max(persona) END AS persona,
      CASE WHEN count(actor)=count(*) THEN json_group_array(actor) END AS actors
    FROM links GROUP BY book_id
  )`

type CatalogMode = 'catalog' | 'active'
function layers(mode: CatalogMode | 'single') {
  const filter = {
    single: 'AND b.id=$book',
    catalog: '',
    active: `AND (w.book_id IS NOT NULL OR c.book_id IS NOT NULL OR EXISTS(
      SELECT 1 FROM character_lorebooks a WHERE a.book_id=b.id AND ($chat IS NULL OR EXISTS(
        SELECT 1 FROM chat_participants p WHERE p.chat_id=$chat AND p.character_id=a.character_id AND p.controller='ai'
      ))
    ) OR EXISTS(
      SELECT 1 FROM persona_lorebooks a WHERE a.book_id=b.id AND ($chat IS NULL OR a.character_id=${activePersona})
    ))`,
  }[mode]
  return `WITH layers AS (
    SELECT b.id AS book_id, w.book_id AS world_book, c.chat_id,
      coalesce(w.rowid,c.rowid) AS position
    FROM lorebooks b
    LEFT JOIN world_lorebooks w ON w.book_id=b.id
    LEFT JOIN lorebook_links c ON c.book_id=b.id AND c.chat_id=$chat
    WHERE b.world_id=$world ${filter}
  )`
}

// Resolve additions and removals by ID before fetching text. Pages, exports and prompts share this view.
const entryKeys = (onlyActive = false) => `, sources AS (
  SELECT l.*,e.id AS id,0 AS depth,e.rowid AS seq FROM layers l JOIN book_entries e ON e.book_id=l.book_id
  ${onlyActive ? 'WHERE l.world_book IS NOT NULL OR l.chat_id IS NOT NULL' : ''}
  UNION ALL
  SELECT l.*,o.entry_id,1,o.rowid FROM layers l JOIN lorebook_overrides o
    ON o.book_id=l.world_book AND o.chat_id IS NULL AND o.kind='add'
  UNION ALL
  SELECT l.*,o.entry_id,2,o.rowid FROM layers l JOIN lorebook_overrides o
    ON o.book_id=l.book_id AND o.chat_id=l.chat_id AND o.kind='add'
), visible AS (
  SELECT s.*,w.rowid AS wrow,c.rowid AS crow,f.visibility AS required_visibility FROM sources s
  LEFT JOIN card_entry_filters f ON f.entry_id=s.id
  LEFT JOIN lorebook_overrides w ON w.book_id=s.world_book AND w.entry_id=s.id AND w.chat_id IS NULL
  LEFT JOIN lorebook_overrides c ON c.book_id=s.book_id AND c.entry_id=s.id AND c.chat_id=s.chat_id
  WHERE w.kind IS NOT 'hide' AND c.kind IS NOT 'hide' AND (f.entry_id IS NULL OR f.visibility IS NOT NULL)
)`

const definitions = (source = 'visible') => `, inherited AS (
  SELECT v.*,e.definition AS source,e.original,
    CASE w.kind WHEN 'edit' THEN json_patch(e.definition,w.patch) WHEN 'add' THEN w.patch ELSE e.definition END AS parent,
    max(ifnull(e.updated_at,0),ifnull(w.updated_at,0)) AS parent_time
  FROM ${source} v
  LEFT JOIN book_entries e ON v.depth=0 AND e.rowid=v.seq
  LEFT JOIN lorebook_overrides w ON w.rowid=v.wrow
), edited AS (
  SELECT i.*,
    CASE c.kind WHEN 'edit' THEN json_patch(i.parent,c.patch) WHEN 'add' THEN c.patch ELSE i.parent END AS draft,
    max(i.parent_time,ifnull(c.updated_at,0)) AS updated_at
  FROM inherited i LEFT JOIN lorebook_overrides c ON c.rowid=i.crow
), resolved AS (
  SELECT e.*,u.uid,CASE WHEN required_visibility IS NULL THEN draft
    ELSE json_set(draft,'$.visibility',json(required_visibility)) END AS definition FROM edited e
    JOIN book_entry_ids u ON u.book_id=e.book_id AND u.entry_id=e.id
)`

const single = layers('single') + entryKeys()
export const bookEntries = single + definitions()
export const pageEntries =
  single + definitions('(SELECT * FROM visible ORDER BY depth,seq LIMIT $limit OFFSET $offset)')
// Rank only the small entry references. Sorting the merged bodies spills large books to SQLite temp files.
export const promptEntries =
  promptLayers +
  entryKeys() +
  `, ordered AS (
    SELECT *, row_number() OVER (
      ORDER BY actors IS NOT NULL,world_book IS NULL,position,book_id,depth,seq
    ) AS ordinal FROM visible
  )` +
  definitions('ordered') +
  `
  , books AS MATERIALIZED (
    SELECT l.book_id,coalesce(c.patch->>'name',w.patch->>'name',b.name) AS book_name,CASE
      WHEN a.book_id IS NULL THEN NULL
      WHEN json_type(c.patch,'$.cardBudget') IS NOT NULL THEN json_extract(c.patch,'$.cardBudget')
      WHEN json_type(w.patch,'$.cardBudget') IS NOT NULL THEN json_extract(w.patch,'$.cardBudget')
      ELSE json_extract(b.metadata,'$.token_budget') END AS card_budget
    FROM layers l JOIN lorebooks b ON b.id=l.book_id LEFT JOIN card_lorebooks a ON a.book_id=l.book_id
    LEFT JOIN lorebook_overrides w ON w.book_id=l.world_book AND w.entry_id='' AND w.chat_id IS NULL
    LEFT JOIN lorebook_overrides c ON c.book_id=l.book_id AND c.entry_id='' AND c.chat_id=l.chat_id
  )
  SELECT ordinal,id,uid,definition,updated_at,chat_id,actors,persona,book_id,book_name,card_budget
    FROM resolved JOIN books USING(book_id)`

const audience = `(SELECT json_group_array(character_id) FROM character_lorebooks WHERE book_id=b.id) AS actors,
  (SELECT json_group_array(character_id) FROM persona_lorebooks WHERE book_id=b.id) AS personas`

function audienceOf(row: Record<string, unknown>) {
  return {
    actors: JSON.parse(String(row.actors)) as string[],
    personas: JSON.parse(String(row.personas)) as string[],
  }
}

// 选择器仅读取书名与绑定关系，避免加载条目。
export function personaChoices(db: DatabaseSync, world: number) {
  return db
    .prepare(`SELECT b.id,b.revision,coalesce(json_extract(o.patch,'$.name'),b.name) AS name,${audience}
      FROM lorebooks b LEFT JOIN world_lorebooks w ON w.book_id=b.id
      LEFT JOIN lorebook_overrides o ON o.book_id=w.book_id AND o.chat_id IS NULL AND o.entry_id=''
      WHERE b.world_id=? ORDER BY name COLLATE NOCASE,b.id`)
    .all(world)
    .map((row) => ({ id: String(row.id), name: String(row.name), revision: Number(row.revision), ...audienceOf(row) }))
}

const header = `SELECT b.id,b.name,b.description,b.revision,b.updated_at AS updatedAt,
  l.world_book,l.chat_id,w.patch AS world_patch,c.patch AS chat_patch,
  a.character_id AS card_id,a.original_budget,a.skipped,
  CASE WHEN a.character_id IS NOT NULL THEN json_extract(b.metadata,'$.token_budget') END AS card_budget,
  (SELECT count(*) FROM card_entry_filters f WHERE f.book_id=b.id AND f.visibility IS NULL) AS unmapped,
  (SELECT count(*) FROM lorebook_links WHERE book_id=b.id) AS links,
  ${audience},
  (SELECT source FROM lorebook_sources WHERE book_id=b.id) AS origin,
  EXISTS(SELECT 1 FROM lorebook_overrides WHERE book_id=b.id) AS hasOverrides,
  EXISTS(SELECT 1 FROM lorebook_overrides WHERE book_id=b.id AND
    chat_id IS l.chat_id AND (l.chat_id IS NOT NULL OR l.world_book IS NOT NULL)) AS overridden
  FROM layers l JOIN lorebooks b ON b.id=l.book_id
  LEFT JOIN card_lorebooks a ON a.book_id=b.id
  LEFT JOIN lorebook_overrides w ON w.book_id=l.world_book AND w.entry_id='' AND w.chat_id IS NULL
  LEFT JOIN lorebook_overrides c ON c.book_id=b.id AND c.entry_id='' AND c.chat_id=l.chat_id`

type Details = { name: string; description: string; cardBudget: number | null }
function describe(row: Record<string, unknown>) {
  const source: Details = {
    name: String(row.name),
    description: String(row.description),
    cardBudget: row.card_budget == null ? null : Number(row.card_budget),
  }
  const inherited: Details = { ...source, ...JSON.parse(String(row.world_patch ?? '{}')) }
  const visible: Details = { ...inherited, ...JSON.parse(String(row.chat_patch ?? '{}')) }
  const scope: 'chat' | 'world' | 'base' = row.chat_id !== null ? 'chat' : row.world_book !== null ? 'world' : 'base'
  const info = {
    id: String(row.id),
    ...visible,
    cardId: row.card_id == null ? null : String(row.card_id),
    originalBudget: row.original_budget == null ? null : Number(row.original_budget),
    skipped: Number(row.skipped ?? 0),
    unmapped: Number(row.unmapped),
    revision: Number(row.revision),
    updatedAt: Number(row.updatedAt),
    links: Number(row.links),
    ...audienceOf(row),
    origin: row.origin == null ? null : String(row.origin),
    linked: scope === 'chat',
    worldLinked: row.world_book !== null,
    scope,
    readOnly: scope === 'base' && Number(row.links) > 0,
    overridden: !!row.overridden,
    hasOverrides: !!row.hasOverrides,
  }
  return { info, parent: scope === 'chat' ? inherited : source, owner: scope === 'chat' ? Number(row.chat_id) : null }
}

export function bookView(db: DatabaseSync, world: number, book: string, chat?: number, revision?: number) {
  const row = db.prepare(`${layers('single')} ${header}`).get({ world, book, chat: chat ?? null })
  if (!row) throw new DomainError('BOOK_NOT_FOUND')
  if (revision !== undefined && row.revision !== revision) throw new Conflict('BOOK_CONFLICT')
  return describe(row)
}

export function catalog(db: DatabaseSync, world: number, chat?: number, mode: CatalogMode = 'catalog') {
  const args = { world, chat: chat ?? null }
  // Count inactive books' entries by index without joining overrides or parsing entry text.
  const rows = db
    .prepare(`${layers(mode)}, books AS (${header})${entryKeys(true)},
    counts AS (SELECT book_id,count(*) AS n FROM visible GROUP BY book_id)
    SELECT b.*, CASE WHEN b.world_book IS NULL AND b.chat_id IS NULL
      THEN (SELECT count(*) FROM book_entries WHERE book_id=b.id)-b.unmapped
      ELSE coalesce(c.n,0) END AS n
    FROM books b LEFT JOIN counts c ON c.book_id=b.id ORDER BY b.updatedAt DESC,b.id`)
    .all(args)
  return rows.map((row) => ({ ...describe(row).info, count: Number(row.n) }))
}
