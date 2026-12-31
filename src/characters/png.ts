import { crc32, inflateSync } from 'node:zlib'
import { maxUploadBytes } from '../../shared/images.ts'
import { maxCardBytes } from '../../shared/imports.ts'
import { DomainError } from '../i18n/index.ts'
import { decodeBase64, png } from './media.ts'

const assetKey = 'chara-ext-asset_:'
function corrupt(): never {
  throw new DomainError('PNG_CORRUPT')
}

// iTXt stores a compression flag, method, language and translated keyword before the text.
function text(data: Buffer, offset: number, type: string, remaining: number) {
  let compressed = false
  if (type === 'iTXt') {
    const flag = data[offset]
    if ((flag !== 0 && flag !== 1) || data[offset + 1] !== 0) corrupt()
    compressed = flag === 1
    offset += 2
    for (let n = 0; n < 2; n++) {
      const end = data.indexOf(0, offset)
      if (end < 0) corrupt()
      offset = end + 1
    }
  } else if (type === 'zTXt') {
    if (data[offset++] !== 0) corrupt()
    compressed = true
  }
  const bytes = data.subarray(offset)
  if (!compressed) {
    if (bytes.length > remaining) throw new DomainError('CARD_TOO_LARGE')
    return bytes
  }
  try {
    return inflateSync(bytes, { maxOutputLength: Math.max(1, remaining) })
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ERR_BUFFER_TOO_LARGE')
      throw new DomainError('CARD_TOO_LARGE')
    return corrupt()
  }
}

// Image sanitization never decompresses text. Importers only decode their own keywords within one shared budget.
export function pngParts(buffer: Buffer, mode: 'image' | 'card' | { key: string; values: Set<string> } = 'image') {
  if (!buffer.subarray(0, 8).equals(png)) throw new DomainError('INVALID_CARD_PNG')
  let cursor = 8
  const v2 = new Set<string>(),
    v3 = new Set<string>()
  const keywords = new Map<string, Set<string>>()
  if (mode === 'card') {
    keywords.set('chara', v2)
    keywords.set('ccv3', v3)
  } else if (typeof mode === 'object') keywords.set(mode.key, mode.values)
  const assets = new Map<string, string>()
  const parts: Buffer[] = [png]
  let count = 0,
    hasPixels = false,
    remaining = mode === 'card' ? maxCardBytes : maxUploadBytes
  while (cursor + 12 <= buffer.length && count++ < 20000) {
    const size = buffer.readUInt32BE(cursor)
    const type = buffer.toString('latin1', cursor + 4, cursor + 8)
    const end = cursor + size + 12
    if (end > buffer.length || crc32(buffer.subarray(cursor + 4, end - 4)) !== buffer.readUInt32BE(end - 4)) break
    if (count === 1 ? type !== 'IHDR' || size !== 13 : type === 'IHDR') break
    if (type === 'IEND') {
      if (size !== 0 || !hasPixels || end !== buffer.length) break
      return { parts, end: buffer.subarray(cursor, end), v2, v3, assets }
    }
    if (type === 'IDAT' && size) hasPixels = true
    if (type === 'tEXt' || type === 'iTXt' || type === 'zTXt') {
      if (keywords.size) {
        const data = buffer.subarray(cursor + 8, end - 4)
        const index = data.indexOf(0)
        if (index <= 0 || index > 1024) corrupt()
        const key = data.toString('utf8', 0, index)
        const target = keywords.get(key.toLowerCase())
        if (target || (mode === 'card' && key.startsWith(assetKey))) {
          const bytes = text(data, index + 1, type, remaining)
          remaining -= bytes.length
          if (remaining < 0) throw new DomainError('CARD_TOO_LARGE')
          const value = bytes.toString('latin1')
          if (target) target.add(value)
          else {
            const name = key.slice(assetKey.length)
            if (!name || (assets.has(name) && assets.get(name) !== value)) corrupt()
            assets.set(name, value)
          }
        }
      }
    } else if (!['eXIf', 'tIME'].includes(type)) parts.push(buffer.subarray(cursor, end))
    cursor = end
  }
  return corrupt()
}

export function pngPayload(buffer: Buffer, key: string) {
  const values = new Set<string>()
  pngParts(buffer, { key: key.toLowerCase(), values })
  if (values.size !== 1) throw new DomainError('INVALID_LORE_FILE')
  return decodeBase64(values.values().next().value!)
}
