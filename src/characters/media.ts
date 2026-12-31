import { DomainError } from '../i18n/index.ts'

export const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
const jpeg = Buffer.from([255, 216, 255])
const imageFormats = new Set(['png', 'jpeg', 'gif', 'webp', 'avif'])

function mime(ext: string) {
  const type = ext.replace(/^\./, '').toLowerCase()
  if (type === 'jpg') return 'image/jpeg'
  return imageFormats.has(type) ? `image/${type}` : undefined
}

// The AVIF brand can be either the major brand or a compatible brand in an ISO BMFF file type box.
function avif(bytes: Buffer) {
  if (bytes.length < 16 || bytes.toString('latin1', 4, 8) !== 'ftyp') return false
  let end = bytes.readUInt32BE(0),
    start = 8
  if (end === 1) {
    if (bytes.length < 24 || bytes.readUInt32BE(8) !== 0) return false
    start = 16
    end = bytes.readUInt32BE(12)
  }
  if (end > bytes.length || end < start + 8 || end % 4 !== 0) return false
  for (let i = start; i < end; i += 4) {
    if (i === start + 4) continue
    const brand = bytes.toString('latin1', i, i + 4)
    if (brand === 'avif' || brand === 'avis') return true
  }
  return false
}
function detect(bytes: Buffer) {
  if (bytes.subarray(0, 8).equals(png)) return 'image/png'
  if (bytes.subarray(0, 3).equals(jpeg)) return 'image/jpeg'
  if (bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') return 'image/webp'
  if (/^GIF8[79]a$/.test(bytes.toString('latin1', 0, 6))) return 'image/gif'
  if (avif(bytes)) return 'image/avif'
}

export function imageType(bytes: Buffer) {
  const type = detect(bytes)
  if (!type) throw new DomainError('UNSUPPORTED_IMAGE')
  return type
}

// Node's base64 decoder ignores invalid characters and accepts truncated input.
export function decodeBase64(value: string) {
  const data = value.replace(/[\r\n\t ]/g, '')
  if (
    !data ||
    data.length % 4 === 1 ||
    /[^A-Za-z0-9+/=]/.test(data) ||
    (data.includes('=') && (!/^[^=]+={1,2}$/.test(data) || data.length % 4 !== 0))
  )
    throw new DomainError('INVALID_CHARACTER_CARD')
  return Buffer.from(data, 'base64')
}

const binary = 'data:application/octet-stream;base64,'
export function assetUri(ext: string, bytes: Buffer) {
  const type = mime(ext)
  return (type && type === detect(bytes) ? `data:${type};base64,` : binary) + bytes.toString('base64')
}
export function inactiveImage(asset: { ext: string; uri: string }) {
  return !!mime(asset.ext) && asset.uri.startsWith(binary)
}

export function inlineImage(uri: string, ext?: string) {
  const header = /^data:image\/([a-z]+);base64,/i.exec(uri)
  const type = header && mime(header[1]!)
  if (!type || !header || (ext !== undefined && mime(ext) !== type)) throw new DomainError('UNSUPPORTED_IMAGE')
  const bytes = decodeBase64(uri.slice(header[0].length))
  if (imageType(bytes) !== type) throw new DomainError('UNSUPPORTED_IMAGE')
  return bytes
}
