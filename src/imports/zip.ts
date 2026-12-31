import { readSync } from 'node:fs'
import { crc32, inflateRawSync } from 'node:zlib'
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

// The upload owner keeps the descriptor open throughout each worker's lifetime.
// Positional reads never share a mutable cursor with another reader.
export type ZipSource = Buffer | { fd: number; length: number }
type Limits = { files: number; bytes: number; invalid: ErrorCode; limit: ErrorCode }
export interface ZipMember {
  size: number
  read(): Buffer
}

function slice(input: ZipSource, offset: number, size: number) {
  if (offset < 0 || size < 0 || offset + size > input.length) throw new RangeError('ZIP read out of range')
  if (Buffer.isBuffer(input)) return input.subarray(offset, offset + size)
  const result = Buffer.allocUnsafe(size)
  let pos = 0
  while (pos < size) {
    const n = readSync(input.fd, result, pos, size - pos, offset + pos)
    if (!n) throw new RangeError('Short ZIP read')
    pos += n
  }
  return result
}

// Read the bounded directory once. Only inflate a member on demand and never extract a name to disk.
export function zipIndex(input: ZipSource, limits: Limits) {
  function invalid(): never {
    throw new DomainError(limits.invalid)
  }
  function limit(): never {
    throw new DomainError(limits.limit)
  }
  try {
    const length = Math.min(input.length, 65535 + 22)
    const tail = slice(input, input.length - length, length)
    const end = tail.lastIndexOf(directoryEnd)
    if (end < 0 || end + 22 + tail.readUInt16LE(end + 20) !== length || tail.readUInt32LE(end + 4) !== 0) invalid()
    const count = tail.readUInt16LE(end + 10)
    const directorySize = tail.readUInt32LE(end + 12)
    if (count > limits.files || directorySize > 32 * 1024 * 1024) limit()
    if (!count || tail.readUInt16LE(end + 8) !== count) invalid()
    const directoryOffset = input.length - length + end - directorySize
    const base = directoryOffset - tail.readUInt32LE(end + 16)
    if (base < 0) invalid()
    const directory = slice(input, directoryOffset, directorySize)
    const seen = new Set<string>()
    const files = new Map<string, ZipMember>()
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
    let cursor = 0,
      total = 0
    for (let i = 0; i < count; i++) {
      if (directory.readUInt32LE(cursor) !== 0x02014b50 || directory.readUInt16LE(cursor + 34) !== 0) invalid()
      const flags = directory.readUInt16LE(cursor + 8)
      const method = directory.readUInt16LE(cursor + 10)
      const crc = directory.readUInt32LE(cursor + 16)
      const compressed = directory.readUInt32LE(cursor + 20)
      const size = directory.readUInt32LE(cursor + 24)
      const n = directory.readUInt16LE(cursor + 28)
      const attrs = directory.readUInt32LE(cursor + 38)
      const offset = base + directory.readUInt32LE(cursor + 42)
      const raw = directory.subarray(cursor + 46, cursor + 46 + n)
      cursor += 46 + n + directory.readUInt16LE(cursor + 30) + directory.readUInt16LE(cursor + 32)
      if (cursor > directorySize || n > 4096 || !n) invalid()
      const name = decoder.decode(raw)
      const folder = name.endsWith('/')
      const path = zipPath(folder ? name.slice(0, -1) : name, invalid)
      const key = path.toLowerCase()
      const kind = attrs >>> 28
      if (seen.has(key) || (kind !== 0 && kind !== (folder ? 4 : 8)) || attrs & 0x400) invalid()
      seen.add(key)
      total += size
      if (total > limits.bytes || size === 0xffffffff || compressed === 0xffffffff) limit()
      if (flags & 0x2041 || (method !== 0 && method !== 8) || (folder && size)) invalid()
      if (method === 0 && size !== compressed) invalid()
      // Deflate can expand incompressible input slightly. Bound compressed reads too.
      if (compressed > size * 2 + 65536) invalid()
      const header = slice(input, offset, 30 + n)
      const data = offset + header.length + header.readUInt16LE(28)
      const localFlags = header.readUInt16LE(6)
      const descriptor = (localFlags & 8) !== 0
      if (
        header.readUInt32LE(0) !== 0x04034b50 ||
        (localFlags & ~8) !== (flags & ~8) ||
        (!descriptor && (flags & 8) !== 0) ||
        header.readUInt16LE(8) !== method ||
        header.readUInt16LE(26) !== n ||
        !header.subarray(30).equals(raw) ||
        data + compressed > directoryOffset ||
        (!descriptor &&
          (header.readUInt32LE(14) !== crc ||
            header.readUInt32LE(18) !== compressed ||
            header.readUInt32LE(22) !== size))
      )
        invalid()
      // Streaming writers may omit the descriptor flag in the central directory.
      // Trust the local layout only when all three values match the directory.
      if (descriptor) {
        const after = data + compressed
        const record = slice(input, after, 16)
        const pos = record.readUInt32LE(0) === 0x08074b50 ? 4 : 0
        if (
          after + pos + 12 > directoryOffset ||
          record.readUInt32LE(pos) !== crc ||
          record.readUInt32LE(pos + 4) !== compressed ||
          record.readUInt32LE(pos + 8) !== size
        )
          invalid()
      }
      const read = () => {
        try {
          const payload = slice(input, data, compressed)
          const bytes = method === 0 ? payload : inflateRawSync(payload, { maxOutputLength: Math.max(size, 1) })
          if (bytes.length !== size || crc32(bytes) !== crc) invalid()
          return bytes
        } catch {
          return invalid()
        }
      }
      if (folder) read()
      else files.set(path, { size, read })
    }
    if (cursor !== directorySize) invalid()
    return files
  } catch (error) {
    if (error instanceof DomainError) throw error
    return invalid()
  }
}
