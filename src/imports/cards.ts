import { randomUUID } from 'node:crypto'
import type { CardChoices } from '../../shared/imports.ts'
import type { Character } from '../characters/character.ts'
import type { ChatStore } from '../chats/store.ts'
import { Conflict, DomainError } from '../i18n/index.ts'
import { readCard } from './card-reader.ts'
import type { Downloader } from './remote.ts'

type Target = Pick<Character, 'id' | 'updatedAt'>
type CardInput = { bytes: Buffer } | { source: string } | { ticket: string }
type File = { bytes: Buffer; avatar?: Buffer }
type Preview = { file: File; target?: Target; timer: NodeJS.Timeout }

// Only ambiguous remote files need retention. Limit each application to four uploads, each bounded by maxUploadBytes.
const maxPreviews = 4
const previewLifetime = 5 * 60_000

export function createCardImports(store: ChatStore, downloader: Downloader) {
  const previews = new Map<string, Preview>()
  const closing = new AbortController()
  let reading = 0
  function forget(ticket: string) {
    clearTimeout(previews.get(ticket)?.timer)
    previews.delete(ticket)
  }
  function hold(file: File, target?: Target) {
    if (previews.size >= maxPreviews) forget(previews.keys().next().value!)
    const ticket = randomUUID()
    const timer = setTimeout(() => forget(ticket), previewLifetime).unref()
    previews.set(ticket, { file, target, timer })
    return ticket
  }

  async function importCard(
    input: CardInput,
    parent: AbortSignal,
    target?: Target,
    index?: number,
  ): Promise<Character | CardChoices> {
    const signal = AbortSignal.any([parent, closing.signal])
    let file: File
    if ('ticket' in input) {
      const saved = previews.get(input.ticket)
      if (!saved || saved.target?.id !== target?.id || saved.target?.updatedAt !== target?.updatedAt)
        throw new Conflict('IMPORT_PREVIEW_EXPIRED')
      if (index === undefined) throw new DomainError('INVALID_CARD_VARIANT')
      file = saved.file
    } else if ('source' in input) {
      if (index !== undefined) throw new DomainError('INVALID_CARD_VARIANT')
      if (target) store.characters.assertCurrent(target.id, target.updatedAt)
      file = await downloader.character(input.source, signal)
    } else file = input

    if (signal.aborted) throw new DomainError('REQUEST_CANCELLED')
    if (reading >= 2) throw new Conflict('CARD_IMPORT_BUSY')
    // Consume the ticket before yielding to the decoder so concurrent confirmations cannot create duplicate cards.
    if ('ticket' in input) forget(input.ticket)
    reading++
    const decoded = await readCard(file.bytes, index, signal).finally(() => {
      reading--
    })
    if (signal.aborted) throw new DomainError('REQUEST_CANCELLED')
    if ('variants' in decoded) {
      if (target) store.characters.assertCurrent(target.id, target.updatedAt)
      const { variants } = decoded
      return 'source' in input ? { variants, ticket: hold(file, target) } : { variants }
    }
    const saved = store.transaction(() => {
      const data = decoded.card
      const avatar = file.avatar ?? decoded.avatar
      if (avatar) data.avatar = store.images.add(Buffer.from(avatar.buffer, avatar.byteOffset, avatar.byteLength))
      return target ? store.characters.replace(target.id, target.updatedAt, data) : store.characters.create(data)
    })
    return saved
  }

  return {
    importCard,
    close() {
      closing.abort()
      for (const ticket of previews.keys()) forget(ticket)
    },
  }
}
