import { randomUUID } from 'node:crypto'
import { type FileHandle, open, statfs, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { maxBackupBytes, uploadChunkBytes } from '../../../shared/tavern-import.ts'
import { Conflict, DomainError } from '../../i18n/index.ts'

const diskBudget = 2 * maxBackupBytes
let reserved = 0

// Keep the archive beside the account DB, off the system temp volume. Unlink the random
// file immediately so neither a crash nor a restart leaves a readable backup behind.
export async function createUpload(db: string, size: number, copyConflicts: boolean) {
  if (!Number.isSafeInteger(size) || size <= 0 || size > maxBackupBytes) throw new DomainError('BACKUP_LIMIT')
  if (reserved + size > diskBudget) throw new Conflict('BACKUP_BUSY')
  const directory = dirname(db)
  const path = join(directory, `.upload-${randomUUID()}`)
  reserved += size
  let file: FileHandle | undefined
  try {
    const stats = await statfs(directory)
    if (stats.bavail * stats.bsize < size + 64 * 1024 ** 2) throw new DomainError('BACKUP_DISK')
    file = await open(path, 'wx+', 0o600)
    await unlink(path)
    return new Upload(file, size, copyConflicts)
  } catch (error) {
    reserved -= size
    await file?.close()
    throw error
  }
}

class Upload {
  readonly ticket = randomUUID()
  readonly copyConflicts: boolean
  private readonly capacity: number
  private size: number
  private readonly file: FileHandle
  private length = 0

  constructor(file: FileHandle, size: number, copyConflicts: boolean) {
    this.file = file
    this.capacity = size
    this.size = size
    this.copyConflicts = copyConflicts
  }
  get status() {
    return { ticket: this.ticket, offset: this.length }
  }
  get source() {
    if (this.size !== this.length) throw new Conflict('BACKUP_OFFSET')
    return { fd: this.file.fd, length: this.length }
  }
  async close() {
    reserved -= this.capacity
    await this.file.close()
  }

  // Publish the offset only after writing a whole chunk. Failed writes can be
  // repeated at the same offset without appending partial data twice.
  async receive(request: Request, offset?: number) {
    if (this.length === this.size || (offset ?? 0) !== this.length) throw new Conflict('BACKUP_OFFSET')
    if (!request.body) throw new DomainError('BACKUP_EMPTY')
    const chunked = offset !== undefined
    const limit = chunked ? Math.min(this.size - this.length, uploadChunkBytes) : this.size
    const header = request.headers.get('content-length')
    if (header !== null && Number(header) > limit) throw new DomainError('BACKUP_LIMIT')
    let written = 0
    for await (const chunk of request.body) {
      if (request.signal.aborted) throw new DomainError('REQUEST_CANCELLED')
      if (written + chunk.byteLength > limit) throw new DomainError('BACKUP_LIMIT')
      let start = 0
      while (start < chunk.byteLength) {
        const { bytesWritten } = await this.file.write(chunk, start, chunk.byteLength - start, this.length + written)
        if (!bytesWritten) throw new DomainError('BACKUP_DISK')
        written += bytesWritten
        start += bytesWritten
      }
    }
    if (!written) throw new DomainError('BACKUP_EMPTY')
    if ((chunked && written !== limit) || (header !== null && Number(header) !== written))
      throw new Conflict('BACKUP_OFFSET')
    this.length += written
    if (!chunked && header === null) this.size = this.length
    return this.status
  }
}

export type BackupUpload = Awaited<ReturnType<typeof createUpload>>
