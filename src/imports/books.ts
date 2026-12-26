import type { ChatStore } from '../chats/store.ts'
import { Conflict, DomainError } from '../i18n/index.ts'
import { bookSource, references } from './links.ts'
import type { Downloader } from './remote.ts'

export function createBookImports(store: ChatStore, downloader: Downloader) {
  const { books, cast } = store
  async function remote(world: number, value: string, signal: AbortSignal) {
    store.worlds.get(world)
    const origin = bookSource(value)
    if (books.hasSource(world, origin)) throw new Conflict('BOOK_SOURCE_EXISTS')
    const file = await downloader.book(origin, signal)
    if (signal.aborted) throw new DomainError('REQUEST_CANCELLED')
    store.worlds.get(world)
    return books.importSource(world, origin, file.name, file.book)
  }

  function resolve(world: number, actor: string, selection?: string) {
    const { data } = cast.get(world, actor)
    const refs = references(data)
    const targets = []
    for (const { info } of refs.values()) {
      if (selection && info.key !== selection) continue
      if (info.kind === 'local') targets.push({ key: info.key, name: info.title })
      else if (info.source) targets.push({ key: info.key, source: info.source })
    }
    return { data, refs, matches: books.references(world, actor, targets) }
  }

  function card(world: number, actor: string) {
    const { data, refs, matches } = resolve(world, actor)
    const related = Array.from(refs.values(), ({ info }) => {
      const match = matches.get(info.key)
      return { ...info, bookId: match?.id, linked: match?.linked ?? false }
    })
    return { name: data.name, book: data.characterBook, related }
  }

  async function relate(world: number, actor: string, key: string, enabled: boolean, signal: AbortSignal) {
    const selected = () => {
      const { refs, matches } = resolve(world, actor, key)
      const ref = refs.get(key)
      if (!ref || ref.info.kind === 'unsupported') throw new Conflict('BOOK_REFERENCE_CHANGED')
      return { ...ref, known: matches.get(key) }
    }
    const before = selected()
    const { info } = before
    const file =
      enabled && !before.known && info.kind === 'remote' && info.source
        ? await downloader.book(info.source, signal)
        : undefined
    if (signal.aborted) throw new DomainError('REQUEST_CANCELLED')
    return store.transaction(() => {
      // Another download, a card replacement or a world edit may have committed while awaiting the network.
      const { known, raw } = file ? selected() : before
      if (known) {
        if (known.linked !== enabled) books.linkCharacter(world, known.id, known.revision, actor, enabled)
        return { id: known.id, count: known.count, skipped: 0 }
      }
      if (!info.source || !enabled || !(raw || file)) throw new Conflict('BOOK_REFERENCE_CHANGED')
      const saved = books.importSource(world, info.source, file?.name ?? info.title, file?.book ?? raw)
      books.linkCharacter(world, saved.id, 1, actor, true)
      return saved
    })
  }

  return { card, remote, relate }
}
