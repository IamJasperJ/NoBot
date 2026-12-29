import { checkRender, equal } from './utilities.js'
export function worldbookApi({ read, write }, host) {
  const snapshots = new Map()
  const logic = { any: 'and_any', all: 'and_all', notAll: 'not_all', none: 'not_any' }
  const position = {
    before: 'before_character_definition',
    after: 'after_character_definition',
    noteBefore: 'before_author_note',
    noteAfter: 'after_author_note',
    depth: 'at_depth',
    exampleBefore: 'before_example_messages',
    exampleAfter: 'after_example_messages',
    outlet: 'outlet',
  }
  function entry(e, bookId) {
    return {
      uid: e.uid,
      bookId,
      entryId: e.id,
      name: e.title,
      content: e.content,
      enabled: e.enabled,
      strategy: {
        type: e.constant ? 'constant' : e.vectorized ? 'vectorized' : 'selective',
        keys: e.keys,
        keys_secondary: { keys: e.secondary, logic: logic[e.logic] },
        scan_depth: e.scanDepth ?? 'same_as_global',
      },
      position: { type: position[e.position], role: e.role, depth: e.depth, order: e.insertionOrder ?? e.priority },
      probability: e.probability,
      recursion: {
        prevent_incoming: e.excludeRecursion,
        prevent_outgoing: e.preventRecursion,
        delay_until: e.delayUntilRecursion || null,
      },
      effect: { sticky: e.sticky || null, cooldown: e.cooldown || null, delay: e.delay || null },
    }
  }
  function resolve(name) {
    const books = read('books').filter((b) => b.name === name)
    if (books.length !== 1) throw Error('Missing or ambiguous worldbook')
    return books[0]
  }
  async function getWorldbook(name) {
    const book = resolve(name)
    const prior = snapshots.get(name)
    if (prior?.book.id === book.id && prior.book.revision === book.revision) return structuredClone(prior.entries)
    const ids = [],
      entries = []
    for (;;) {
      const { result } = await host.data('books.read', { book: book.id, offset: entries.length })
      if (result.revision !== book.revision) throw Error('Worldbook changed')
      for (const e of result.entries) {
        ids.push(e.id)
        entries.push(entry(e, book.id))
      }
      if (entries.length > 2048) throw Error('Worldbook exceeds the 2048 entry limit')
      if (!result.more) break
    }
    snapshots.set(name, { book, ids, entries })
    return structuredClone(entries)
  }
  async function replaceWorldbook(name, entries, options) {
    checkRender(options)
    const book = resolve(name)
    const snapshot = snapshots.get(name)
    if (book.scope !== 'chat' || snapshot?.book.id !== book.id || snapshot.book.revision !== book.revision)
      throw Error('Read the current chat-linked worldbook before editing')
    if (entries.length !== snapshot.entries.length) throw Error('Only existing worldbook entries can be edited')
    const changes = []
    for (const [i, next] of entries.entries()) {
      const prev = snapshot.entries[i]
      if (equal(next, prev)) continue
      const { content, enabled, name: title } = next
      if (!equal({ ...prev, content, enabled, name: title }, next))
        throw Error('Only entry names, content and activation can be changed')
      changes.push({ entry: snapshot.ids[i], content, enabled, title })
    }
    if (changes.length) {
      await write('books', { book: book.id, revision: book.revision, changes })
      snapshots.delete(name)
    }
  }
  return {
    getWorldbook,
    replaceWorldbook,
    getWorldbookNames: () => read('books').map((b) => b.name),
    getGlobalWorldbookNames: () =>
      read('books')
        .filter((b) => b.scope === 'world')
        .map((b) => b.name),
    getChatWorldbookName(chat) {
      if (chat !== 'current') throw Error('Only the current chat is accessible')
      const books = read('books').filter((b) => b.scope === 'chat')
      if (books.length > 1) throw Error('Multiple worldbooks are bound to this chat')
      return books[0]?.name ?? null
    },
    async updateWorldbookWith(name, fn, options) {
      const entries = await getWorldbook(name)
      const base = snapshots.get(name)
      const next = await fn(entries)
      if (snapshots.get(name) !== base) throw Error('Worldbook changed during update')
      await replaceWorldbook(name, next, options)
      return next
    },
  }
}
