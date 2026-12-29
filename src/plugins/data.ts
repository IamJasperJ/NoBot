import { createHash } from 'node:crypto'
import { z } from 'zod'
import { historyWindow } from '../../shared/generation.ts'
import type { DataPermission } from '../../shared/plugins.ts'
import { documentPatch } from '../../shared/variables.ts'
import type { ChatCursor, ChatStore } from '../chats/store.ts'
import { Conflict, DomainError } from '../i18n/index.ts'
import { loreSettings } from '../lore/settings.ts'
import type { LoreEntry } from '../lore/store.ts'
import { generationSchema } from '../prompt/generation.ts'
import { builtins, definitionSchema } from '../prompt/preset.ts'
import { variableChange } from '../variables/schema.ts'

const revision = z.number().int().nonnegative()
const message = z.strictObject({ id: z.number().int().positive(), text: z.string().min(1).max(80000) })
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
const publicEntry = (e: LoreEntry) => !e.personaId && !e.characterIds.length && !e.visibility?.length
function invalid(): never {
  throw new DomainError('PLUGIN_DATA_INVALID')
}

// Only the initial read from a host-approved, preset-bound panel needs the executable text.
function scriptSource(store: ChatStore, id: string, rules: (Record<string, unknown> | null)[] = []) {
  const scripts = store.prompts.scripts(id)
  if (!scripts.length) invalid()
  const source = scripts.length === 1 ? scripts[0]!.content : JSON.stringify(scripts.map((script) => script.content))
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
) {
  const { worldId, id } = chat
  const activePreset = () => store.options(chat).promptPreset ?? store.prompts.worldPreset(worldId)
  const storage = () => store.variables.documents.plugin(pluginId, signal)
  const books = () => store.books.list(worldId, id).filter((book) => book.linked || book.worldLinked)
  switch (op) {
    case 'messages.read': {
      const { limit, through } = z
        .strictObject({
          limit: z.number().int().min(1).max(historyWindow).default(128),
          through: z.number().int().positive().optional(),
        })
        .parse(args)
      const names = store.participants.summary(chat)
      return {
        chatId: id,
        ...store.timeline.pluginHistory(chat, limit, through),
        members: names.map((m) => ({ name: m.data.name, role: m.controller === 'human' ? 'user' : 'assistant' })),
      }
    }
    case 'messages.write': {
      const edits = z.array(message).min(1).max(12).parse(args)
      if (new Set(edits.map((e) => e.id)).size !== edits.length) invalid()
      return store.transaction(() => {
        let current = chat
        for (const change of edits) {
          store.timeline.actionMessage(current, change.id)
          current = store.edit(current, change.id, change.text, false).cursor
        }
        return current.revision
      })
    }
    case 'variables.read':
      return store.variables
        .read(chat)
        .entries.filter((v) => v.characterId === null)
        .map(({ name, value }) => ({ name, value }))
    case 'variables.write': {
      const changes = z
        .array(variableChange.omit({ characterId: true }))
        .min(1)
        .max(64)
        .parse(args)
      return store.variables.updateMany(
        chat,
        changes.map((change) => ({ ...change, characterId: null })),
      ).revision
    }
    case 'storage.read':
      return storage().read(worldId)
    case 'storage.write': {
      const { token, patch } = z.strictObject({ token: z.string().max(256), patch: documentPatch }).parse(args)
      return storage().update(worldId, token, patch).token
    }
    case 'preset.read': {
      const { scripts: include } = z.strictObject({ scripts: z.boolean().optional() }).parse(args)
      const { id, revision, builtin, preset } = store.prompts.get(activePreset())
      if (include && scriptPreset !== id) throw new DomainError('PLUGIN_ACCESS_DENIED')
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
        ...(include && scriptSource(store, id, preset.regex?.scripts)),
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
      const item = z.strictObject({ entry: z.string().uuid(), content: z.string().trim().min(1).max(12000) })
      const target = z.strictObject({ book: z.string().uuid(), revision })
      const patch = z
        .union([target.extend(item.shape), target.extend({ changes: z.array(item).min(1).max(64) })])
        .parse(args)
      const changes = 'changes' in patch ? patch.changes : [{ entry: patch.entry, content: patch.content }]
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
            { ...entry, content: change.content },
            id,
          ).revision
        }
        return version
      })
    }
  }
}
