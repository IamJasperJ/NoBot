import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { DataPermission } from '../../shared/plugins.ts'
import type { ChatCursor, ChatStore } from '../chats/store.ts'
import { Conflict, DomainError } from '../i18n/index.ts'
import { loreSettings } from '../lore/settings.ts'
import { publicEntry } from '../lore/store.ts'
import { executeProgram, programRequest } from '../play/program.ts'
import { generationSchema } from '../prompt/generation.ts'
import { builtins, definitionSchema } from '../prompt/preset.ts'
import { messageData } from './message-data.ts'
import { variableData } from './variable-data.ts'

const revision = z.number().int().nonnegative()
// An omitted field must never receive a definition's creation default during a partial update.
const shape = definitionSchema.shape
const promptEdit = z.strictObject({
  identifier: shape.identifier,
  enabled: z.boolean().optional(),
  name: shape.name,
  metadata: shape.metadata,
  triggers: shape.triggers.removeDefault().optional(),
  forbidOverrides: shape.forbidOverrides.removeDefault().optional(),
  content: shape.content.removeDefault().optional(),
  role: shape.role.removeDefault().optional(),
  order: shape.order.removeDefault().optional(),
  depth: shape.depth.removeDefault().optional(),
})
const prompts = z.strictObject({
  id: z.string().uuid(),
  revision,
  edits: z.array(promptEdit).max(512),
  insert: z
    .array(definitionSchema.extend({ enabled: z.boolean() }))
    .max(512)
    .optional(),
  remove: z.array(shape.identifier).max(512).optional(),
  generation: generationSchema.optional(),
  stream: z.boolean().optional(),
  order: z.array(shape.identifier).min(1).max(512).optional(),
  squashSystemMessages: z.boolean().optional(),
})
const selection = z.strictObject({
  revision,
  id: z.string().uuid(),
  fingerprint: z.string().length(64),
  enabled: z.array(revision).max(128),
})
function invalid(): never {
  throw new DomainError('PLUGIN_DATA_INVALID')
}

// Only the initial read from a host-approved, preset-bound panel needs the executable text.
function scriptSource(
  store: ChatStore,
  chat: ChatCursor,
  binding: string,
  rules: (Record<string, unknown> | null)[] = [],
) {
  const scripts = store.prompts.sources.load(chat, binding)
  const source = scripts.some((s) => s.source.kind === 'character')
    ? binding
    : scripts.length === 1
      ? scripts[0]!.content
      : JSON.stringify(scripts.map((s) => s.content))
  return {
    scripts,
    scriptKey: createHash('sha256').update(source).digest('hex'),
    rules: rules.flatMap((r) => (typeof r?.id === 'string' ? [{ id: r.id, disabled: r.disabled === true }] : [])),
  }
}

// Requests are bound to a server-selected chat. Plugins never supply URLs, world IDs, speakers or credentials.
export function pluginData(
  store: ChatStore,
  chat: ChatCursor,
  pluginId: string,
  signal: AbortSignal,
  op: DataPermission,
  args: unknown,
  scriptPreset?: string,
  permissions: ReadonlySet<DataPermission> = new Set([op]),
) {
  const { worldId, id } = chat
  const activePreset = () => store.options(chat).promptPreset ?? store.prompts.worldPreset(worldId)
  const books = () => store.books.list(worldId, id).filter((book) => book.linked || book.worldLinked)
  switch (op) {
    case 'commands.write': {
      const completed = executeProgram(store, chat, programRequest.parse(args), '', permissions)
      if (completed.type === 'run' && completed.operation.type === 'quiet')
        return { draft: completed.operation.request }
      if (completed.type !== 'completed') throw new DomainError('PLUGIN_ACCESS_DENIED')
      return completed.result
    }
    case 'messages.read':
    case 'messages.write':
      return messageData(store, chat, op, args, permissions)
    case 'variables.read':
    case 'variables.write':
    case 'documents.read':
    case 'documents.write':
    case 'characterVariables.read':
    case 'characterVariables.write':
    case 'global.read':
    case 'global.write':
    case 'storage.read':
    case 'storage.write':
      return variableData(store, chat, op, args, permissions, pluginId, signal)
    case 'generation.draft':
    case 'prompt.inject':
    case 'messages.swipes':
    case 'messages.delete':
      return invalid()
    case 'preset.read': {
      const { scripts: include } = z.strictObject({ scripts: z.boolean().optional() }).parse(args)
      const { id, revision, builtin, preset } = store.prompts.get(activePreset())
      if (include && !scriptPreset) throw new DomainError('PLUGIN_ACCESS_DENIED')
      const { name, prompts, order, generation, completion, squashSystemMessages } = preset
      return {
        id,
        revision,
        builtin,
        name,
        prompts,
        order,
        generation,
        stream: completion?.stream,
        squashSystemMessages,
        ...(include && scriptSource(store, chat, scriptPreset!, preset.regex?.scripts)),
      }
    }
    case 'preset.write': {
      const patch = prompts.parse(args)
      if (activePreset() !== patch.id) throw new Conflict('CHAT_REVISION_CONFLICT')
      const { preset } = store.prompts.get(patch.id)
      const slots = new Map(preset.order.map((slot) => [slot.identifier, slot]))
      if (patch.remove?.length || patch.insert?.length) {
        if (!patch.order) invalid()
        const protectedIds = new Set(Array.from(builtins.values()).flatMap((p) => p.prompts.map((d) => d.identifier)))
        for (const identifier of patch.remove ?? []) {
          if (protectedIds.has(identifier) || !slots.delete(identifier)) invalid()
        }
        const removed = new Set(patch.remove)
        preset.prompts = preset.prompts.filter((p) => !removed.has(p.identifier))
        for (const { enabled, ...item } of patch.insert ?? []) {
          if (protectedIds.has(item.identifier) || slots.has(item.identifier) || removed.has(item.identifier)) invalid()
          slots.set(item.identifier, { identifier: item.identifier, enabled })
          preset.prompts.push(item)
        }
      }
      if (patch.order) {
        if (slots.size !== patch.order.length || new Set(patch.order).size !== slots.size) invalid()
        preset.order = patch.order.map((id) => slots.get(id) ?? invalid())
      }
      if (patch.squashSystemMessages !== undefined) preset.squashSystemMessages = patch.squashSystemMessages
      const edits = new Map(patch.edits.map((e) => [e.identifier, e]))
      if (edits.size !== patch.edits.length || patch.edits.some((e) => !slots.has(e.identifier))) invalid()
      for (const slot of preset.order) slot.enabled = edits.get(slot.identifier)?.enabled ?? slot.enabled
      for (const p of preset.prompts) {
        const patch = edits.get(p.identifier)
        if (patch) {
          const { enabled, ...fields } = patch
          Object.assign(p, fields)
        }
      }
      if (patch.generation) preset.generation = { ...preset.generation, ...patch.generation }
      if (patch.stream !== undefined) preset.completion = { ...preset.completion, stream: patch.stream }
      return store.prompts.update(patch.id, patch.revision, preset).revision
    }
    case 'regex.read': {
      const { preset, revision, paused } = store.regex.list(chat)
      return { preset, revision, paused: !!paused }
    }
    case 'regex.write': {
      const patch = selection.parse(args)
      return store.regex.selectPreset(chat, patch.revision, patch.id, patch.fingerprint, patch.enabled).revision
    }
    case 'books.read': {
      if (z.strictObject({ settings: z.literal(true) }).safeParse(args).success)
        return loreSettings.parse(store.prompts.get(activePreset()).preset)
      const { book, entry, offset } = z
        .strictObject({
          book: z.string().uuid().optional(),
          entry: z.string().uuid().optional(),
          offset: z.number().int().min(0).max(1000000).default(0),
        })
        .parse(args)
      if (!book) return books().map(({ id, name, revision, scope }) => ({ id, name, revision, scope }))
      if (!entry) return store.books.publicPage(worldId, book, id, offset)
      if (!books().some((i) => i.id === book)) invalid()
      const result = store.books.entry(worldId, book, entry, id)
      if (!publicEntry(result.entry)) invalid()
      return result
    }
    case 'books.write': {
      const item = z.strictObject({
        entry: z.string().uuid(),
        content: z.string().trim().min(1).max(65536),
        enabled: z.boolean().optional(),
        title: z.string().trim().max(120).optional(),
      })
      const target = z.strictObject({ book: z.string().uuid(), revision })
      const patch = z
        .union([target.extend(item.shape), target.extend({ changes: z.array(item).min(1).max(64) })])
        .parse(args)
      const changes = 'changes' in patch ? patch.changes : [patch]
      if (new Set(changes.map((c) => c.entry)).size !== changes.length) invalid()
      return store.transaction(() => {
        if (!books().some((i) => i.id === patch.book && i.linked)) invalid()
        let version = patch.revision
        for (const change of changes) {
          const { entry } = store.books.entry(worldId, patch.book, change.entry, id)
          if (!publicEntry(entry)) invalid()
          version = store.books.change(
            worldId,
            patch.book,
            version,
            change.entry,
            {
              ...entry,
              content: change.content,
              enabled: change.enabled ?? entry.enabled,
              title: change.title ?? entry.title,
            },
            id,
          ).revision
        }
        return version
      })
    }
  }
}
