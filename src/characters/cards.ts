import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { crc32 } from 'node:zlib'
import { z } from 'zod'
import { DomainError } from '../i18n/index.ts'
import { type Character, type CharacterData, parseCharacter } from './character.ts'

const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
const emptyPng = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
)

export function imageType(buffer: Buffer) {
  if (buffer.subarray(0, 8).equals(png)) return 'image/png'
  if (buffer.subarray(0, 3).equals(Buffer.from([255, 216, 255]))) return 'image/jpeg'
  if (buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') return 'image/webp'
  if (buffer.toString('ascii', 0, 4) === 'GIF8') return 'image/gif'
  throw new DomainError('UNSUPPORTED_IMAGE')
}

function pngParts(buffer: Buffer) {
  if (imageType(buffer) !== 'image/png') throw new DomainError('INVALID_CARD_PNG')
  let cursor = 8
  let v2: string | undefined
  let v3: string | undefined
  const parts: Buffer[] = [png]
  let count = 0
  while (cursor + 12 <= buffer.length && count++ < 20000) {
    const size = buffer.readUInt32BE(cursor)
    const type = buffer.toString('latin1', cursor + 4, cursor + 8)
    const end = cursor + size + 12
    if (end > buffer.length || crc32(buffer.subarray(cursor + 4, end - 4)) !== buffer.readUInt32BE(end - 4)) break
    if (count === 1 && (type !== 'IHDR' || size !== 13)) break
    if (type === 'IEND') return { parts, end: buffer.subarray(cursor, end), metadata: v2 ?? v3 }
    if (type === 'tEXt' || type === 'iTXt') {
      const data = buffer.subarray(cursor + 8, end - 4)
      const index = data.indexOf(0)
      const key = data.toString('utf8', 0, Math.max(0, index)).toLowerCase()
      const value = data.toString('utf8', index + (type === 'tEXt' ? 1 : 5))
      if (key === 'chara') v2 = value
      if (key === 'ccv3') v3 = value
    } else if (!['zTXt', 'eXIf', 'tIME'].includes(type)) parts.push(buffer.subarray(cursor, end))
    cursor = end
  }
  throw new DomainError('PNG_CORRUPT')
}

function textChunk(key: string, card: object) {
  const data = Buffer.from(`tEXt${key}\0${Buffer.from(JSON.stringify(card)).toString('base64')}`)
  const chunk = Buffer.alloc(data.length + 8)
  chunk.writeUInt32BE(data.length - 4)
  data.copy(chunk, 4)
  chunk.writeUInt32BE(crc32(data), data.length + 4)
  return chunk
}

const obj = z.record(z.string(), z.unknown())
export function parseCard(raw: unknown): CharacterData {
  const outer = obj.parse(raw)
  if (outer.spec !== undefined || outer.spec_version !== undefined) {
    const v2 = outer.spec === 'chara_card_v2' && outer.spec_version === '2.0'
    const v3 = outer.spec === 'chara_card_v3' && outer.spec_version === '3.0'
    if ((!v2 && !v3) || !outer.data) throw new DomainError('INVALID_CHARACTER_CARD')
  }
  const data = outer.data === undefined ? outer : obj.parse(outer.data)
  const ext = obj.parse(data.extensions ?? {})
  const publicDescription = data.publicDescription ?? ext.nobot_public_description
  delete ext.nobot_public_description
  const talkativeness = ext.talkativeness ?? data.talkativeness ?? outer.talkativeness
  return parseCharacter({
    name: data.name,
    description: data.description,
    publicDescription,
    personality: data.personality,
    talkativeness: typeof talkativeness === 'string' ? Number(talkativeness) : talkativeness,
    scenario: data.scenario,
    greeting: data.first_mes ?? data.greeting,
    alternateGreetings: data.alternate_greetings ?? data.alternateGreetings,
    exampleDialogue: data.mes_example ?? data.exampleDialogue,
    systemPrompt: data.system_prompt ?? data.systemPrompt,
    postHistoryInstructions: data.post_history_instructions ?? data.postHistoryInstructions,
    creator: data.creator,
    creatorNotes: data.creator_notes ?? data.creatorNotes,
    characterVersion: data.character_version ?? data.characterVersion,
    characterBook: data.character_book,
    tags: data.tags,
    extensions: ext,
  })
}

export function exportCard(card: CharacterData) {
  const extensions = { ...card.extensions }
  // SillyTavern may store numbers as strings. Preserve the original representation until the value changes.
  if (Number(extensions.talkativeness ?? 0.5) !== card.talkativeness) extensions.talkativeness = card.talkativeness
  if (card.publicDescription) extensions.nobot_public_description = card.publicDescription
  return {
    spec: 'chara_card_v2',
    spec_version: '2.0',
    data: {
      name: card.name,
      description: card.description,
      personality: card.personality,
      scenario: card.scenario,
      first_mes: card.greeting,
      alternate_greetings: card.alternateGreetings,
      mes_example: card.exampleDialogue,
      system_prompt: card.systemPrompt,
      post_history_instructions: card.postHistoryInstructions,
      creator: card.creator,
      creator_notes: card.creatorNotes,
      character_version: card.characterVersion,
      tags: card.tags,
      ...(card.characterBook ? { character_book: card.characterBook } : {}),
      extensions,
    },
  }
}

export class ImageStore {
  private db: DatabaseSync
  constructor(db: DatabaseSync) {
    this.db = db
  }

  add(input: Buffer) {
    if (input.length > 12 * 1024 * 1024) throw new DomainError('IMAGE_TOO_LARGE')
    const type = imageType(input)
    let bytes = input
    if (type === 'image/png') {
      const { parts, end } = pngParts(input)
      bytes = Buffer.concat([...parts, end])
    }
    const id = createHash('sha256').update(bytes).digest('hex')
    this.db.prepare('INSERT OR IGNORE INTO images VALUES (?,?,?)').run(id, type, bytes)
    return `/api/images/${id}`
  }

  get(id: string) {
    const row = this.db.prepare('SELECT * FROM images WHERE id=?').get(id)
    if (!row || !(row.data instanceof Uint8Array)) throw new DomainError('AVATAR_NOT_FOUND')
    return { type: String(row.type), body: Buffer.from(row.data) }
  }

  import(input: Buffer) {
    let text: string
    const hasImage = input.subarray(0, 8).equals(png)
    if (hasImage) {
      const metadata = pngParts(input).metadata
      if (!metadata) throw new DomainError('CARD_DATA_MISSING')
      text = Buffer.from(metadata, 'base64').toString('utf8')
    } else text = input.toString('utf8').replace(/^\uFEFF/, '')
    let data: unknown
    try {
      data = JSON.parse(text)
    } catch {
      throw new DomainError('CARD_READ_FAILED')
    }
    const card = parseCard(data)
    if (hasImage) card.avatar = this.add(input)
    return card
  }

  exportPng(card: Character, supplied?: Buffer) {
    let image = supplied
    if (!image && card.avatar?.startsWith('/api/images/')) {
      const asset = this.get(card.avatar.slice('/api/images/'.length))
      if (asset.type === 'image/png') image = asset.body
    }
    const { parts, end } = pngParts(image ?? emptyPng)
    return Buffer.concat([...parts, textChunk('chara', exportCard(card)), end])
  }
}
