import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { crc32 } from 'node:zlib'
import { z } from 'zod'
import { imagePrefix, maxUploadBytes as maxBytes } from '../../shared/images.ts'
import { type CardVariant, maxCardBytes } from '../../shared/imports.ts'
import { DomainError } from '../i18n/index.ts'
import { patternFor } from '../lore/match.ts'
import { saveMedia } from '../storage/media.ts'
import { isArchive } from './archive.ts'
import { type Character, type CharacterData, parseCharacter } from './character.ts'
import { archiveDefinitions, readDocument } from './formats.ts'

import { assetUri, decodeBase64, imageType, inlineImage, png } from './media.ts'
import { pngParts } from './png.ts'

export { imageType } from './media.ts'
export { pngPayload } from './png.ts'

const emptyPng = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
)

// The container is the default portrait. Explicit embedded icons travel with the card in every format.
function resolveAssets(card: CharacterData, assets: Map<string, string> | undefined, size: number) {
  let avatar: Buffer | undefined
  const entries = card.v3?.assets ?? []
  const icons = entries.filter((item) => item.type.toLowerCase() === 'icon')
  const primary = icons.find((item) => item.name.toLowerCase() === 'main') ?? icons[0]
  for (const asset of entries) {
    if (asset.uri.startsWith('__asset:')) {
      const value = assets?.get(asset.uri.slice('__asset:'.length))
      if (!value) throw new DomainError('INVALID_CHARACTER_CARD')
      size += value.length
      if (size > maxCardBytes) throw new DomainError('CARD_TOO_LARGE')
      asset.uri = assetUri(asset.ext, decodeBase64(value))
    }
    if (asset === primary && asset.uri.startsWith('data:')) avatar = inlineImage(asset.uri, asset.ext)
  }
  return avatar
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
  const v3 = outer.spec === 'chara_card_v3' && outer.spec_version === '3.0'
  if (outer.spec !== undefined || outer.spec_version !== undefined) {
    const v2 = outer.spec === 'chara_card_v2' && outer.spec_version === '2.0'
    if ((!v2 && !v3) || !outer.data) throw new DomainError('INVALID_CHARACTER_CARD')
  }
  const data = outer.data === undefined ? outer : obj.parse(outer.data)
  const ext = obj.parse(data.extensions ?? {})
  const publicDescription = data.publicDescription ?? ext.nobot_public_description
  const personaInjection = data.personaInjection ?? ext.nobot_persona_injection
  delete ext.nobot_persona_injection
  delete ext.nobot_public_description
  const talkativeness = ext.talkativeness ?? data.talkativeness ?? outer.talkativeness
  return parseCharacter({
    name: data.name,
    // Preserve the source reference for export only. Never fetch it or use it as a local image.
    ...(typeof data.avatar === 'string' && { sourceAvatar: data.avatar }),
    description: data.description ?? data.context,
    publicDescription,
    ...(personaInjection !== undefined && { personaInjection }),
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
    ...(v3 && { v3: { group_only_greetings: [], ...data } }),
  })
}

export type CardVersion = '2' | '3'
export function exportCard(card: CharacterData, version: CardVersion = card.v3 ? '3' : '2') {
  const extensions = { ...card.extensions }
  // SillyTavern may store numbers as strings. Preserve the original representation until the value changes.
  if (Number(extensions.talkativeness ?? 0.5) !== card.talkativeness) extensions.talkativeness = card.talkativeness
  if (card.personaInjection) extensions.nobot_persona_injection = card.personaInjection
  if (card.publicDescription) extensions.nobot_public_description = card.publicDescription
  const v3 = version === '3'
  const book = card.characterBook
  const characterBook =
    book && v3
      ? {
          ...book,
          entries: book.entries.map((entry) => ({
            ...entry,
            use_regex: entry.use_regex ?? entry.keys.some(patternFor),
          })),
        }
      : book
  return {
    spec: v3 ? 'chara_card_v3' : 'chara_card_v2',
    spec_version: v3 ? '3.0' : '2.0',
    data: {
      name: card.name,
      ...(card.sourceAvatar !== undefined && { avatar: card.sourceAvatar }),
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
      ...(characterBook ? { character_book: characterBook } : {}),
      ...(v3 && (card.v3 ?? { group_only_greetings: [] })),
      extensions,
    },
  }
}

// Select complete definitions. Never merge independent PNG revisions or characters from one archive.
export function cardSource(input: Buffer) {
  if (input.length > maxCardBytes) throw new DomainError('CARD_TOO_LARGE')
  const archive = isArchive(input) ? archiveDefinitions(input) : undefined
  const image = !archive && input.subarray(0, 8).equals(png) ? pngParts(input, 'card') : undefined
  const records = image ? [...(image.v3.size ? image.v3 : image.v2)] : []
  const count = archive?.length ?? (image ? records.length : 1)
  if (!count) throw new DomainError('CARD_DATA_MISSING')

  function read(index: number, preview = false) {
    if (!Number.isInteger(index) || index < 0 || index >= count) throw new DomainError('INVALID_CARD_VARIANT')
    if (archive) {
      const raw = archive[index]!(preview)
      const card = parseCard(raw)
      return { card, avatar: preview ? undefined : resolveAssets(card, undefined, 0) }
    }
    let text: string
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(image ? decodeBase64(records[index]!) : input)
    } catch {
      throw new DomainError('CARD_READ_FAILED')
    }
    const card = parseCard(readDocument(text))
    if (image?.v3.size && !card.v3) throw new DomainError('INVALID_CHARACTER_CARD')
    const avatar = preview ? undefined : resolveAssets(card, image?.assets, Buffer.byteLength(text))
    return { card, avatar: avatar ?? (image && !preview ? Buffer.concat([...image.parts, image.end]) : undefined) }
  }

  function summaries(): CardVariant[] {
    return Array.from({ length: count }, (_, index) => {
      try {
        const { card } = read(index, true)
        return {
          index,
          name: card.name.slice(0, 120),
          version: card.v3 ? 3 : 2,
          description: card.description.length,
          opening: card.greeting.trim().slice(0, 100),
          alternates: card.alternateGreetings.length,
          notes: card.creatorNotes.length,
          tags: card.tags.length,
          entries: card.characterBook?.entries.length ?? 0,
        }
      } catch (error) {
        if (!(error instanceof DomainError || error instanceof z.ZodError)) throw error
        return { index, invalid: true as const }
      }
    })
  }
  return { count, read, summaries }
}

export class ImageStore {
  private db: DatabaseSync
  constructor(db: DatabaseSync) {
    this.db = db
  }

  add(input: Buffer, reserved = false) {
    if (input.length > maxBytes) throw new DomainError('IMAGE_TOO_LARGE')
    const type = imageType(input)
    let bytes = input
    if (type === 'image/png') {
      const { parts, end } = pngParts(input)
      bytes = Buffer.concat([...parts, end])
    }
    return this.save(type, bytes, reserved)
  }

  private save(type: string, bytes: Buffer, reserved: boolean) {
    const id = createHash('sha256').update(bytes).digest('hex')
    saveMedia(this.db, 'images', id, type, bytes, reserved)
    return imagePrefix + id
  }

  get(id: string) {
    const row = this.db.prepare('SELECT * FROM images WHERE id=?').get(id)
    if (!row || !(row.data instanceof Uint8Array)) throw new DomainError('AVATAR_NOT_FOUND')
    return { type: String(row.type), body: Buffer.from(row.data.buffer, row.data.byteOffset, row.data.byteLength) }
  }

  import(input: Buffer | ReturnType<typeof cardSource>, index?: number) {
    const source = Buffer.isBuffer(input) ? cardSource(input) : input
    if (index === undefined && source.count > 1) throw new DomainError('INVALID_CARD_VARIANT')
    const { card, avatar } = source.read(index ?? 0)
    if (avatar) card.avatar = this.add(avatar)
    return card
  }

  exportPng(card: Character, supplied?: Buffer, version?: CardVersion) {
    let image = supplied
    if (!image && card.avatar?.startsWith('/api/images/')) {
      const asset = this.get(card.avatar.slice('/api/images/'.length))
      if (asset.type === 'image/png') image = asset.body
    }
    const { parts, end } = pngParts(image ?? emptyPng)
    const payload = exportCard(card, version)
    const key = payload.spec === 'chara_card_v3' ? 'ccv3' : 'chara'
    return Buffer.concat([...parts, textChunk(key, payload), end])
  }
}
