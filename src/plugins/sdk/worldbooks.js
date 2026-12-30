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
    const entries = []
    for (;;) {
      const { result } = await host.data('books.read', { book: book.id, offset: entries.length })
      if (result.revision !== book.revision) throw Error('Worldbook changed')
      for (const e of result.entries) {
        entries.push(entry(e, book.id))
      }
      if (entries.length > 2048) throw Error('Worldbook exceeds the 2048 entry limit')
      if (!result.more) break
    }
    snapshots.set(name, { book, entries })
    return structuredClone(entries)
  }
  function reverse(table, value) {
    const key = Object.keys(table).find((k) => table[k] === value)
    if (key === undefined) throw Error('Invalid worldbook option')
    return key
  }
  function keys(values) {
    return values.map((key) => (key instanceof RegExp ? key.toString() : key))
  }
  // A supplied partial object edits only its own leaves, even for nested strategy and position settings.
  const fields = {
    name: 'title',
    content: 'content',
    enabled: 'enabled',
    probability: 'probability',
    strategy: {
      type: (type) => {
        if (!['constant', 'vectorized', 'selective'].includes(type)) throw Error('Invalid worldbook strategy')
        return { constant: type === 'constant', vectorized: type === 'vectorized' }
      },
      keys: (v) => ({ keys: keys(v) }),
      keys_secondary: { keys: (v) => ({ secondary: keys(v) }), logic: (v) => ({ logic: reverse(logic, v) }) },
      scan_depth: (v) => ({ scanDepth: v === 'same_as_global' ? null : v }),
    },
    position: {
      type: (v) => ({ position: reverse(position, v) }),
      role: 'role',
      depth: 'depth',
      order: (v) => ({ insertionOrder: v, priority: v }),
    },
    recursion: {
      prevent_incoming: 'excludeRecursion',
      prevent_outgoing: 'preventRecursion',
      delay_until: (v) => ({ delayUntilRecursion: v ?? 0 }),
    },
    effect: {
      sticky: (v) => ({ sticky: v ?? 0 }),
      delay: (v) => ({ delay: v ?? 0 }),
      cooldown: (v) => ({ cooldown: v ?? 0 }),
    },
  }
  function patch(next, previous, shape = fields) {
    if (!next || typeof next !== 'object' || Array.isArray(next)) throw Error('Invalid worldbook entry')
    const result = {}
    for (const [key, value] of Object.entries(next)) {
      if (shape === fields && ['uid', 'bookId', 'entryId'].includes(key)) continue
      if (!Object.hasOwn(shape, key)) throw Error(`Unsupported worldbook field: ${key}`)
      const field = shape[key]
      if (typeof field === 'object') Object.assign(result, patch(value, previous?.[key], field))
      else if (!equal(value, previous?.[key])) {
        if (typeof field === 'string') result[field] = value
        else Object.assign(result, field(value))
      }
    }
    return result
  }
  function chatBooks(chat) {
    if (chat !== 'current') throw Error('Only the current chat is accessible')
    return read('books')
      .filter((b) => b.scope === 'chat')
      .map((b) => b.name)
  }
  function getChatWorldbookName(chat) {
    const books = chatBooks(chat)
    if (books.length > 1) throw Error('Multiple worldbooks are bound to this chat')
    return books[0] ?? null
  }
  async function replaceWorldbook(name, entries, options) {
    checkRender(options)
    if (!Array.isArray(entries) || entries.length > 2048) throw Error('Invalid worldbook size')
    if (!snapshots.has(name)) await getWorldbook(name)
    const book = resolve(name)
    const snapshot = snapshots.get(name)
    if (book.scope !== 'chat' || snapshot?.book.id !== book.id || snapshot.book.revision !== book.revision)
      throw Error('Read the current chat-linked worldbook before editing')
    const remaining = new Map(snapshot.entries.map((e) => [e.uid, e]))
    const changes = []
    for (const next of entries) {
      const previous = remaining.get(next.uid)
      if (
        (next.bookId !== undefined && next.bookId !== book.id) ||
        (next.entryId !== undefined && next.entryId !== previous?.entryId) ||
        (next.uid !== undefined && !previous)
      )
        throw Error('Unknown or duplicate worldbook entry')
      const value = patch(next, previous)
      if (previous) remaining.delete(previous.uid)
      if (!previous || Object.keys(value).length) changes.push(previous ? { entry: previous.entryId, ...value } : value)
    }
    for (const old of remaining.values()) changes.push({ entry: old.entryId, remove: true })
    if (changes.length) {
      await write('books', { book: book.id, revision: book.revision, changes })
      snapshots.delete(name)
    }
  }
  async function updateWorldbookWith(name, fn, options) {
    const entries = await getWorldbook(name)
    const base = snapshots.get(name)
    const next = await fn(entries)
    if (snapshots.get(name) !== base) throw Error('Worldbook changed during update')
    await replaceWorldbook(name, next, options)
    return getWorldbook(name)
  }
  async function createWorldbook(name, entries = [], options) {
    checkRender(options)
    if (typeof name !== 'string' || !name.trim() || name !== name.trim()) throw Error('Invalid worldbook name')
    if (read('books').some((b) => b.name === name)) return false
    await write('books', { create: name, entries: entries.map((item) => patch(item)) })
    snapshots.delete(name)
    return true
  }
  return {
    getWorldbook,
    replaceWorldbook,
    updateWorldbookWith,
    createWorldbook,
    getWorldbookNames: () => read('books').map((b) => b.name),
    getGlobalWorldbookNames: () =>
      read('books')
        .filter((b) => b.worldLinked)
        .map((b) => b.name),
    getChatWorldbookNames: chatBooks,
    getChatWorldbookName,
    async getOrCreateChatWorldbook(chat, name) {
      const existing = getChatWorldbookName(chat)
      if (existing !== null) return existing
      const title = name ?? `Chat ${crypto.randomUUID()}`
      if (!(await createWorldbook(title))) throw Error('Worldbook already exists')
      return title
    },
    async createOrReplaceWorldbook(name, entries = [], options) {
      if (await createWorldbook(name, entries, options)) return true
      await replaceWorldbook(name, entries, options)
      return false
    },
    async deleteWorldbook(name) {
      if (!read('books').some((b) => b.name === name)) return false
      const { id: book, revision } = resolve(name)
      await write('books', { book, revision, remove: true })
      snapshots.delete(name)
      return true
    },
    async createWorldbookEntries(name, entries, options) {
      const old = await getWorldbook(name)
      const known = new Set(old.map((e) => e.uid))
      await replaceWorldbook(name, old.concat(entries), options)
      const worldbook = await getWorldbook(name)
      return { worldbook, new_entries: worldbook.filter((e) => !known.has(e.uid)) }
    },
    async deleteWorldbookEntries(name, predicate, options) {
      const deleted_entries = []
      const worldbook = await updateWorldbookWith(
        name,
        (entries) =>
          entries.filter((item) => {
            const remove = predicate(structuredClone(item))
            if (typeof remove !== 'boolean') throw Error('A synchronous worldbook predicate is required')
            if (remove) deleted_entries.push(item)
            return !remove
          }),
        options,
      )
      return { worldbook, deleted_entries }
    },
  }
}
