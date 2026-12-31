import { crc32, inflateRawSync } from 'node:zlib'
import { unzipSync } from 'fflate'
import type { ErrorCode } from '../i18n/en.ts'
import { DomainError } from '../i18n/index.ts'

export function zipPath(path: string, invalidArchive: () => never) {
  const parts = path.normalize('NFC').split('/')
  if (path.length > 1024 || /[\\:\p{Cc}]/u.test(path) || parts.some((p) => !p || p === '.' || p === '..'))
    invalidArchive()
  return parts.join('/')
}

const localHeader = Buffer.from('PK\x03\x04', 'latin1')
const directoryEnd = Buffer.from('PK\x05\x06', 'latin1')

// CHARX files may have a leading image. ZIP offsets can be relative to the container or to the first ZIP record.
export function isArchive(input: Buffer) {
  if (input.subarray(0, 4).equals(localHeader)) return true
  const end = input.lastIndexOf(directoryEnd)
  return (
    end >= 0 &&
    end + 22 <= input.length &&
    end + 22 + input.readUInt16LE(end + 20) === input.length &&
    input.includes(localHeader)
  )
}

export interface ZipMember {
  size: number
  read(): Buffer
}

// Account for every member up front. Inflate only requested entries and never extract a path to disk.
export function zipIndex(
  input: Buffer,
  limits: { files: number; bytes: number; invalid: ErrorCode; limit: ErrorCode },
) {
  function invalidArchive(): never {
    throw new DomainError(limits.invalid)
  }
  try {
    const end = input.lastIndexOf(directoryEnd)
    if (end < 0 || end + 22 + input.readUInt16LE(end + 20) !== input.length || input.readUInt32LE(end + 4) !== 0)
      invalidArchive()
    const count = input.readUInt16LE(end + 10)
    if (count > limits.files) throw new DomainError(limits.limit)
    if (!count || input.readUInt16LE(end + 8) !== count) invalidArchive()
    const start = end - input.readUInt32LE(end + 12) - input.readUInt32LE(end + 16)
    if (start < 0) invalidArchive()
    const zip = input.subarray(start)
    const central = zip.readUInt32LE(end - start + 16)
    let cursor = central,
      total = 0
    const seen = new Set<string>()
    const files = new Map<string, ZipMember>()
    // Use fflate for ZIP directory metadata, then native DEFLATE with a hard output cap.
    // A fixed output array alone silently truncates a stream with a forged declared size.
    unzipSync(zip, {
      filter({ name, size, originalSize, attrs, compression }) {
        if (zip.readUInt32LE(cursor) !== 0x02014b50) invalidArchive()
        const folder = name.endsWith('/')
        const path = zipPath(folder ? name.slice(0, -1) : name, invalidArchive)
        const key = path.toLowerCase()
        const kind = attrs >>> 28
        if (seen.has(key) || (kind !== 0 && kind !== (folder ? 4 : 8)) || attrs & 0x400) invalidArchive()
        seen.add(key)
        total += originalSize
        if (!Number.isSafeInteger(total) || originalSize < 0 || total > limits.bytes || seen.size > limits.files)
          throw new DomainError(limits.limit)
        const offset = zip.readUInt32LE(cursor + 42)
        const flags = zip.readUInt16LE(cursor + 8)
        const crc = zip.readUInt32LE(cursor + 16)
        const length = zip.readUInt16LE(cursor + 28)
        const data = offset + 30 + length + zip.readUInt16LE(offset + 28)
        if (
          flags & 1 ||
          ![0, 8].includes(compression) ||
          (compression === 0 && size !== originalSize) ||
          zip.readUInt32LE(offset) !== 0x04034b50 ||
          zip.readUInt16LE(offset + 6) !== flags ||
          zip.readUInt16LE(offset + 8) !== compression ||
          zip.readUInt16LE(offset + 26) !== length ||
          !zip.subarray(offset + 30, offset + 30 + length).equals(zip.subarray(cursor + 46, cursor + 46 + length)) ||
          data + size > central ||
          (!(flags & 8) && zip.readUInt32LE(offset + 14) !== crc)
        )
          invalidArchive()
        cursor += 46 + length + zip.readUInt16LE(cursor + 30) + zip.readUInt16LE(cursor + 32)
        if (folder && originalSize) invalidArchive()
        const read = () => {
          try {
            const compressed = zip.subarray(data, data + size)
            const bytes =
              compression === 0
                ? compressed
                : inflateRawSync(compressed, { maxOutputLength: Math.max(originalSize, 1) })
            if (bytes.length !== originalSize || crc32(bytes) !== crc) invalidArchive()
            return bytes
          } catch {
            return invalidArchive()
          }
        }
        if (folder) read()
        else files.set(path, { size: originalSize, read })
        return false
      },
    })
    if (cursor !== end - start || seen.size !== count) invalidArchive()
    return files
  } catch (error) {
    if (error instanceof DomainError) throw error
    return invalidArchive()
  }
}
