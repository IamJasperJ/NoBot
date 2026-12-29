import type { DatabaseSync } from 'node:sqlite'
import { transaction } from '../storage/database.ts'

// 引用随书保留。会话覆写、分支复制和历史恢复共用同一条目标识，不回收已删除的编号。
export const bookIdentitySchema = `
  CREATE TABLE IF NOT EXISTS book_entry_ids (
    book_id TEXT NOT NULL REFERENCES lorebooks(id) ON DELETE CASCADE,
    entry_id TEXT NOT NULL,
    uid INTEGER NOT NULL CHECK(uid BETWEEN 0 AND 9007199254740991),
    PRIMARY KEY(book_id,entry_id),
    UNIQUE(book_id,uid)
  ) STRICT, WITHOUT ROWID;
`

export function sourceUid(value: unknown) {
  const id = typeof value === 'string' && /^(0|[1-9]\d*)$/.test(value) ? Number(value) : value
  return typeof id === 'number' && Number.isSafeInteger(id) && id >= 0 ? id : undefined
}

type Source = { id: string; uid?: unknown }

// 导入时先保留来源编号，再为重复或缺失的条目分配空位。手动添加无需重新读取整本书。
export function assignEntryIds(db: DatabaseSync, book: string, sources: readonly Source[]) {
  if (!sources.length) return
  const insert = db.prepare('INSERT INTO book_entry_ids(book_id,entry_id,uid) VALUES(?,?,?)')
  const pending: string[] = []
  const used = new Set<number>()
  for (const entry of sources) {
    const uid = sourceUid(entry.uid)
    if (uid === undefined || used.has(uid)) pending.push(entry.id)
    else {
      used.add(uid)
      insert.run(book, entry.id, uid)
    }
  }
  let next = 0
  for (const id of pending) {
    while (used.has(next)) next++
    insert.run(book, id, next++)
  }
}

export function ensureEntryId(db: DatabaseSync, book: string, id: string) {
  if (db.prepare('SELECT 1 FROM book_entry_ids WHERE book_id=? AND entry_id=?').get(book, id)) return
  const last = db.prepare('SELECT max(uid) n FROM book_entry_ids WHERE book_id=? AND uid<9007199254740991').get(book)
  let next = Number(last?.n ?? -1) + 1
  if (next === Number.MAX_SAFE_INTEGER) {
    next = 0
    for (const row of db.prepare('SELECT uid FROM book_entry_ids WHERE book_id=? ORDER BY uid').iterate(book)) {
      if (row.uid !== next) break
      next++
    }
  }
  db.prepare('INSERT INTO book_entry_ids(book_id,entry_id,uid) VALUES(?,?,?)').run(book, id, next)
}

// 旧数据库第一次打开时补齐索引。正常启动只做一次 LIMIT 1 探测。
export function initializeBookIds(db: DatabaseSync) {
  const populated = () => db.prepare('SELECT 1 FROM book_entry_ids LIMIT 1').get()
  if (populated() || !db.prepare('SELECT 1 FROM lorebooks LIMIT 1').get()) return
  transaction(db, () => {
    if (populated()) return
    const read = db.prepare(`SELECT id,coalesce(nullif(original->'uid','null'),original->'id') AS uid
      FROM book_entries WHERE book_id=? ORDER BY rowid`)
    const additions = db.prepare(`SELECT entry_id FROM lorebook_overrides WHERE book_id=? AND kind='add'
      GROUP BY entry_id ORDER BY min(rowid)`)
    for (const row of db.prepare('SELECT id FROM lorebooks').iterate()) {
      const book = String(row.id)
      const sources: Source[] = read
        .all(book)
        .map((r) => ({ id: String(r.id), uid: r.uid ? JSON.parse(String(r.uid)) : undefined }))
      for (const addition of additions.iterate(book)) sources.push({ id: String(addition.entry_id) })
      assignEntryIds(db, book, sources)
    }
  })
}
