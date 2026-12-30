import { z } from 'zod'
import type { DataPermission } from '../../shared/plugins.ts'
import type { ChatCursor, ChatStore } from '../chats/store.ts'
import { Conflict, DomainError } from '../i18n/index.ts'
import { bookName } from '../lore/books.ts'
import { entrySchema } from '../lore/store.ts'

// Only the public authoring fields are writable. Validate the complete entry after merging the patch.
const fields = entrySchema.shape
const attributes = z
  .strictObject({
    title: fields.title.removeDefault(),
    content: fields.content,
    enabled: fields.enabled.removeDefault(),
    constant: fields.constant.removeDefault(),
    vectorized: fields.vectorized.removeDefault(),
    keys: fields.keys.removeDefault(),
    secondary: fields.secondary.removeDefault(),
    logic: fields.logic.removeDefault(),
    scanDepth: fields.scanDepth.nullable(),
    position: fields.position.removeDefault(),
    role: fields.role.removeDefault(),
    depth: fields.depth.removeDefault(),
    insertionOrder: fields.insertionOrder,
    priority: fields.priority.removeDefault(),
    probability: fields.probability.removeDefault(),
    excludeRecursion: fields.excludeRecursion.removeDefault(),
    preventRecursion: fields.preventRecursion.removeDefault(),
    delayUntilRecursion: fields.delayUntilRecursion.removeDefault(),
    sticky: fields.sticky.removeDefault(),
    cooldown: fields.cooldown.removeDefault(),
    delay: fields.delay.removeDefault(),
  })
  .partial()
const entry = z.string().uuid()
const change = z.union([
  z.strictObject({ entry, remove: z.literal(true) }),
  attributes.extend({ entry: entry.optional() }),
])
function value(patch: z.infer<typeof attributes>) {
  const { scanDepth, ...rest } = patch
  return scanDepth === undefined ? rest : { ...rest, scanDepth: scanDepth ?? undefined }
}
const target = z.strictObject({ book: entry, revision: z.number().int().positive() })
const request = z.union([
  target.extend({ changes: z.array(change).min(1).max(4096) }),
  z.strictObject({ create: bookName, entries: z.array(attributes).max(2048) }),
  target.extend({ remove: z.literal(true) }),
  target.extend({ ...attributes.shape, entry }),
])

export function writeBook(
  store: ChatStore,
  { worldId, id }: ChatCursor,
  plugin: string,
  args: unknown,
  permissions: ReadonlySet<DataPermission>,
) {
  if (!permissions.has('books.read') || !permissions.has('books.write')) throw new DomainError('PLUGIN_ACCESS_DENIED')
  const patch = request.parse(args)
  if ('create' in patch)
    return store.transaction(() => {
      if (store.books.list(worldId, id).some((b) => (b.linked || b.worldLinked) && b.name === patch.create))
        throw new Conflict('BOOK_CONFLICT')
      const book = store.books.createPublic(worldId, id, plugin, patch.create, patch.entries.map(value))
      return { id: book.id, revision: book.revision }
    })
  const { book, revision, ...input } = patch
  if ('remove' in input) return store.books.removePublic(worldId, id, plugin, book, revision)
  const changes = 'changes' in input ? input.changes : [input]
  return store.books.publicChanges(
    worldId,
    id,
    plugin,
    book,
    revision,
    changes.map(({ entry, ...item }) => ('remove' in item ? { entry } : { entry, value: value(item) })),
  ).revision
}
