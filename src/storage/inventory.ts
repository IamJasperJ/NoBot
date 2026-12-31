import { createHash, randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads'
import type { StorageCleanup, StoragePreview, StorageSize } from '../../shared/storage.ts'
import { Conflict, DomainError } from '../i18n/index.ts'
import { isBusy, transaction } from './database.ts'

const graceDays = 7
const previewLifetime = 10 * 60_000
const empty = (): StorageSize => ({ count: 0, bytes: 0 })
const buckets = ['images', 'playback_clips'] as const
type Inventory = Omit<StoragePreview, 'ticket'> & { fingerprint: string }
type Task = { task: 'storage'; file: string; expected?: string; now: number }

function add(size: StorageSize, bytes: number) {
  size.count++
  size.bytes += bytes
}

function measure(db: DatabaseSync, query: string): StorageSize {
  const row = db.prepare(query).get()!
  return { count: Number(row.n), bytes: Number(row.bytes) }
}

// Media references may be bare IDs, URLs embedded in Markdown/CSS, or nested
// JSON (including retired speakers, non-selected swipes and recovery copies).
// Visit text fields once. Do not decode media blobs or retain any source text.
function markReferences(db: DatabaseSync, candidates: Map<string, number>) {
  let prefixes: Set<string> | undefined
  const quote = (name: string) => `"${name.replaceAll('"', '""')}"`
  const tables = db
    .prepare(
      "SELECT name FROM main.sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*' AND name NOT IN ('images','playback_clips','media_lifetime')",
    )
    .all()
  const columns = db.prepare("SELECT name FROM pragma_table_info(?) WHERE type='TEXT'")
  for (const { name } of tables) {
    if (!candidates.size) return
    const fields = columns.all(name!).map((col) => quote(String(col.name)))
    if (!fields.length) continue
    const query = `SELECT ${fields.join(',')} FROM ${quote(String(name))} WHERE ${fields.map((c) => `octet_length(${c})>=64`).join(' OR ')}`
    for (const row of db.prepare(query).iterate()) {
      for (const text of Object.values(row)) {
        if (typeof text !== 'string' || text.length < 64) continue
        for (const match of text.matchAll(/[0-9a-f]{64,}/gi)) {
          const run = match[0].toLowerCase()
          if (run.length === 64) candidates.delete(run)
          else {
            // A bare ID can abut other hex digits. Test fixed-width prefixes
            // only on long runs rather than trying every asset against every field.
            prefixes ??= new Set(Array.from(candidates.keys(), (id) => id.slice(0, 8)))
            for (let i = 0; i <= run.length - 64; i++) {
              if (prefixes.has(run.slice(i, i + 8))) candidates.delete(run.slice(i, i + 64))
            }
          }
          if (!candidates.size) return
        }
      }
      if (!candidates.size) return
    }
  }
}

function inventory(db: DatabaseSync, now: number, expected?: string): Inventory {
  const images = empty(),
    clips = empty(),
    protectedRecent = empty(),
    protectedUnknown = empty()
  const reclaimable: StorageCleanup = { images: empty(), clips: empty() }
  const digest = createHash('sha256')
  const remove: Record<(typeof buckets)[number], string[]> = { images: [], playback_clips: [] }
  const candidates = new Map<string, number>()
  const cutoff = now - graceDays * 86400000
  for (const table of buckets) {
    const rows = db.prepare(`SELECT a.id,length(a.data) bytes,l.touched FROM ${table} a
      LEFT JOIN media_lifetime l ON l.kind=? AND l.id=a.id ORDER BY a.id`)
    for (const row of rows.iterate(table)) {
      const size = Number(row.bytes)
      add(table === 'images' ? images : clips, size)
      const id = String(row.id)
      if (row.touched == null || !/^[a-f0-9]{64}$/.test(id)) add(protectedUnknown, size)
      else if (Number(row.touched) > cutoff) add(protectedRecent, size)
      else {
        candidates.set(id, size)
        remove[table].push(id)
      }
    }
  }
  markReferences(db, candidates)
  for (const table of buckets) {
    remove[table] = remove[table].filter((id) => candidates.has(id))
    for (const id of remove[table]) {
      const size = candidates.get(id)!
      add(table === 'images' ? reclaimable.images : reclaimable.clips, size)
      digest.update(`${table}:${id}:${size}\n`)
    }
  }
  const fingerprint = digest.digest('hex')
  if (expected !== undefined) {
    if (expected !== fingerprint) throw new Conflict('STORAGE_CHANGED')
    for (const table of buckets) {
      if (!remove[table].length) continue
      const ids = JSON.stringify(remove[table])
      const deleted = db.prepare(`DELETE FROM ${table} WHERE id IN (SELECT value FROM json_each(?))`).run(ids)
      if (deleted.changes !== remove[table].length) throw new Conflict('STORAGE_CHANGED')
      db.prepare('DELETE FROM media_lifetime WHERE kind=? AND id IN (SELECT value FROM json_each(?))').run(table, ids)
    }
  }
  // A recovery version owns only its state and retained differences. Never charge
  // every version for the same unchanged messages or shared image bytes.
  const chats = db
    .prepare(`SELECT c.id,c.title,count(*) count,sum(octet_length(m.content)) bytes
    FROM messages m JOIN chats c ON c.id=m.chat_id GROUP BY m.chat_id ORDER BY bytes DESC,c.id`)
    .all() as StoragePreview['chats']
  const snapshots = db
    .prepare(`SELECT v.id,v.title,octet_length(v.state) +
    coalesce((SELECT sum(octet_length(content)+coalesce(octet_length(original),0)+coalesce(octet_length(transcript),0))
      FROM version_messages WHERE version=v.id),0) +
    coalesce((SELECT sum(octet_length(data)) FROM version_metadata WHERE version=v.id),0) bytes
    FROM chat_versions v ORDER BY bytes DESC,v.id`)
    .all() as StoragePreview['snapshots']
  return {
    fingerprint,
    images,
    clips,
    protectedRecent,
    protectedUnknown,
    reclaimable,
    graceDays,
    chats,
    snapshots,
    messages: chats.reduce((sum, chat) => ({ count: sum.count + chat.count, bytes: sum.bytes + chat.bytes }), empty()),
    files: measure(
      db,
      `SELECT count(*) n,sum(octet_length(f.value->>'text')) bytes
      FROM message_metadata m CROSS JOIN json_each(m.data,'$.nobot_files') f`,
    ),
    versions: { count: snapshots.length, bytes: snapshots.reduce((sum, v) => sum + v.bytes, 0) },
  }
}

// Recompute the exact selection in the deleting transaction. A preview only
// acquires a read snapshot, so other WAL connections can continue writing.
function inspect(db: DatabaseSync, now: number, expected?: string) {
  if (expected !== undefined) return transaction(db, () => inventory(db, now, expected))
  db.exec('BEGIN')
  try {
    return inventory(db, now)
  } finally {
    db.exec('ROLLBACK')
  }
}

type Result = Inventory | 'STORAGE_CHANGED' | 'STORAGE_BUSY'
if (!isMainThread && workerData?.task === 'storage') {
  const { file, expected, now } = workerData as Task
  const db = new DatabaseSync(file, { readOnly: expected === undefined, timeout: 80 })
  try {
    db.exec('PRAGMA foreign_keys=ON; PRAGMA secure_delete=ON')
    parentPort!.postMessage(inspect(db, now, expected))
  } catch (error) {
    if (isBusy(error) || (error instanceof Conflict && error.code === 'DATABASE_BUSY'))
      parentPort!.postMessage('STORAGE_BUSY')
    else if (error instanceof Conflict && error.code === 'STORAGE_CHANGED') parentPort!.postMessage(error.code)
    else throw error
  } finally {
    db.close()
  }
}

function background(job: Task) {
  return new Promise<Inventory>((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), { workerData: job, execArgv: [], env: {} })
    let result: Result | undefined
    worker.once('message', (item: Result) => {
      result = item
    })
    worker.once('error', () => reject(new DomainError('STORAGE_FAILED')))
    worker.once('exit', (status) => {
      if (status !== 0 || !result) reject(new DomainError('STORAGE_FAILED'))
      else if (typeof result === 'string') reject(new Conflict(result))
      else resolve(result)
    })
  })
}

export class StorageInventory {
  private readonly db: DatabaseSync
  private latest?: { ticket: string; expires: number; fingerprint: string }
  private busy = false
  private imageEpoch = 0

  get imageRevision() {
    return this.imageEpoch
  }

  constructor(db: DatabaseSync) {
    this.db = db
  }

  private async run(expected?: string) {
    if (this.busy || this.db.isTransaction) throw new Conflict('STORAGE_BUSY')
    this.busy = true
    try {
      const file = this.db.location()
      const now = Date.now()
      return file ? await background({ task: 'storage', file, expected, now }) : inspect(this.db, now, expected)
    } finally {
      this.busy = false
    }
  }

  async preview(): Promise<StoragePreview> {
    const { fingerprint, ...stats } = await this.run()
    const ticket = randomUUID()
    this.latest = { ticket, expires: Date.now() + previewLifetime, fingerprint }
    return { ticket, ...stats }
  }

  async cleanup(ticket: string): Promise<StorageCleanup> {
    if (!this.latest || ticket !== this.latest.ticket || Date.now() >= this.latest.expires)
      throw new Conflict('STORAGE_CHANGED')
    const { fingerprint } = this.latest
    this.latest = undefined
    const { reclaimable } = await this.run(fingerprint)
    if (reclaimable.images.count) this.imageEpoch++
    return reclaimable
  }
}
