import type { DatabaseSync } from 'node:sqlite'
import { setImmediate as yieldToServer } from 'node:timers/promises'
import { Conflict, DomainError } from '../i18n/index.ts'
import { selectedSegments } from './branch-path.ts'
import { attachments, imageColumn } from './images.ts'
import type { ChatCursor } from './store.ts'

type Path = Pick<ChatCursor, 'id' | 'worldId' | 'leaf'>

export interface ChatSearch {
  q: string
  limit?: number
  after?: number
  character?: string
}

export interface ChatMatch {
  id: number
  revision: number
  title: string | null
  updatedAt: number
  messageId: number | null
  preview: string | null
}

// Prepare once per search, even when scanning many chats. Restrict every window to one selected path.
export function messageSearch(db: DatabaseSync, starred: boolean, scope: 'chat' | 'world' = 'chat') {
  const ranges = db.prepare(`${selectedSegments(128)}
    SELECT first_id,last_id,m.parent_id FROM selected s CROSS JOIN messages m ON m.id=s.first_id
    WHERE m.chat_id=$chat ORDER BY last_id DESC`)
  // A chat with thousands of swipes can have thousands of segments. Fetch only the next bounded batch.
  function* selected(chat: Path) {
    let leaf = chat.leaf
    while (leaf !== null) {
      const rows = ranges.all({ chat: chat.id, world: chat.worldId, leaf })
      if (!rows.length) break
      yield* rows
      const parent = rows.at(-1)!.parent_id
      leaf = parent === null ? null : Number(parent)
    }
  }
  const base = `FROM messages m WHERE chat_id=$chat AND id BETWEEN $low AND $high ${starred ? 'AND starred=1' : ''}`
  const boundary = db.prepare(`SELECT id ${base} ORDER BY id DESC LIMIT 1 OFFSET 511`)
  // Chat bookmarks can include image-only messages. World searches fetch only text excerpts.
  const media = scope === 'chat' ? `,${imageColumn}` : ''
  const query = db.prepare(`SELECT id,speaker_name,content,created_at,role,starred${media} ${base}
    ${scope === 'world' ? 'AND excluded=0' : ''} AND ($q='' OR instr(lower(content),lower($q))>0)
    ORDER BY id DESC LIMIT $size`)
  return function* scan(chat: Path, text: string, size = 100) {
    for (const range of selected(chat)) {
      const first = Number(range.first_id)
      let high = Number(range.last_id)
      while (high >= first) {
        // Locate each bound using the chat index. Gaps caused by other chats do not create empty batches.
        const bound = text && high - first >= 512 ? boundary.get({ chat: chat.id, low: first, high }) : undefined
        const low = Number(bound?.id ?? first)
        const rows = query.all({ chat: chat.id, low, high, q: text, size }).map((row) => ({
          id: Number(row.id),
          role: String(row.role),
          name: row.speaker_name === null ? null : String(row.speaker_name),
          content: String(row.content),
          createdAt: Number(row.created_at),
          starred: Boolean(row.starred),
          ...attachments(row.image_ids),
        }))
        yield rows
        size -= rows.length
        if (!size) return
        high = low - 1
      }
    }
  }
}

function excerpt(text: string, query: string) {
  const at = text.toLowerCase().indexOf(query)
  const start = Math.max(0, at - 42)
  const end = start + 180
  return (start ? '…' : '') + text.slice(start, end) + (text.length > end ? '…' : '')
}

// Search is explicit. Listing chats never scans their message bodies. A query can match terms in different
// messages of one conversation, but cannot combine hits from different branches or worlds.
export async function searchWorld(db: DatabaseSync, worldId: number, query: ChatSearch, signal?: AbortSignal) {
  signal?.throwIfAborted()
  const terms = [...new Set(query.q.toLowerCase().trim().split(/\s+/).filter(Boolean))].sort(
    (a, b) => b.length - a.length,
  )
  if (!terms.length) throw new DomainError('EMPTY_SEARCH')
  const limit = query.limit ?? 40
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 101) throw new DomainError('INVALID_PAGE_SIZE')
  const scan = messageSearch(db, false, 'world')
  const anchor =
    query.after === undefined
      ? undefined
      : db.prepare('SELECT updated_at FROM chats WHERE world_id=? AND id=?').get(worldId, query.after)
  if (query.after !== undefined && !anchor) throw new DomainError('STALE_LIST')
  const character = query.character
    ? `AND EXISTS(SELECT 1 FROM chat_participants p
     WHERE p.chat_id=c.id AND p.character_id=$character AND p.controller='ai')`
    : ''
  const next = db.prepare(`SELECT c.id,c.revision,c.updated_at,c.active_leaf_id,
      CASE WHEN c.custom_title=1 THEN c.title END AS title
    FROM chats c WHERE c.world_id=$world AND (c.updated_at,c.id)<($time,$after) ${character}
    ORDER BY c.updated_at DESC,c.id DESC LIMIT 32`)
  const args: Record<string, number | string> = {
    world: worldId,
    time: Number(anchor?.updated_at ?? Number.MAX_SAFE_INTEGER),
    after: query.after ?? Number.MAX_SAFE_INTEGER,
  }
  if (query.character) args.character = query.character
  const hits: ChatMatch[] = []
  let last = performance.now()
  while (hits.length < limit) {
    const batch = next.all(args)
    if (!batch.length) break
    for (const row of batch) {
      signal?.throwIfAborted()
      const id = Number(row.id)
      const updatedAt = Number(row.updated_at)
      const title = row.title == null ? null : String(row.title)
      const head = { id, title, revision: Number(row.revision), updatedAt }
      const leaf = row.active_leaf_id === null ? null : Number(row.active_leaf_id)
      if (title && terms.every((s) => title.toLowerCase().includes(s)))
        hits.push({ ...head, messageId: null, preview: null })
      else if (leaf !== null) {
        let latest: { id: number; preview: string } | undefined
        const missing = new Set(terms)
        for (const term of missing) {
          let found = false
          for (const rows of scan({ worldId, id, leaf }, term, 1)) {
            if (performance.now() - last >= 4) {
              await yieldToServer()
              signal?.throwIfAborted()
              last = performance.now()
            }
            const row = rows[0]
            if (!row) continue
            found = true
            const line = row.content.toLowerCase()
            for (const part of missing) if (line.includes(part)) missing.delete(part)
            if (!latest || row.id > latest.id) latest = { id: row.id, preview: excerpt(row.content, term) }
            break
          }
          if (!found) {
            latest = undefined
            break
          }
        }
        if (latest) hits.push({ ...head, messageId: latest.id, preview: latest.preview })
      }
      if (hits.length === limit) break
      args.time = updatedAt
      args.after = id
    }
    if (batch.length < 32) break
    if (performance.now() - last >= 4) {
      await yieldToServer()
      signal?.throwIfAborted()
      last = performance.now()
    }
  }
  // A yield can span a concurrent edit, deletion or branch switch. Never return stale match text.
  if (hits.length) {
    const current = db
      .prepare(`SELECT count(*) AS n FROM json_each(?) h
      CROSS JOIN chats c ON c.id=json_extract(h.value,'$[0]')
      WHERE c.world_id=? AND c.revision=json_extract(h.value,'$[1]')`)
      .get(JSON.stringify(hits.map((h) => [h.id, h.revision])), worldId)
    if (Number(current?.n) !== hits.length) throw new Conflict('CHAT_REVISION_CONFLICT')
  }
  return hits
}
