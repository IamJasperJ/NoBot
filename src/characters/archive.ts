import { maxUploadBytes } from '../../shared/images.ts'
import { DomainError } from '../i18n/index.ts'
import { zipIndex, zipPath } from '../imports/zip.ts'

export { isArchive } from '../imports/zip.ts'

export function invalidArchive(): never {
  throw new DomainError('CARD_ARCHIVE_INVALID')
}

export function readArchive(input: Buffer) {
  const archive = zipIndex(input, {
    files: 512,
    bytes: maxUploadBytes,
    invalid: 'CARD_ARCHIVE_INVALID',
    limit: 'CARD_ARCHIVE_LIMIT',
  })
  // Character archives require integrity checks even for unreferenced assets.
  const files = new Map<string, Buffer>()
  for (const [path, member] of archive) files.set(path, member.read())
  function read(path: string) {
    const bytes = files.get(zipPath(path, invalidArchive))
    if (!bytes) invalidArchive()
    return bytes
  }
  function json(path: string): unknown {
    try {
      return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(read(path)))
    } catch {
      return invalidArchive()
    }
  }
  return { has: (path: string) => files.has(path), read, json }
}
export type CardArchive = ReturnType<typeof readArchive>
