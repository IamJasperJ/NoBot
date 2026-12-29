import { z } from 'zod'
import { historyWindow } from '../../shared/generation.ts'
import type { DataPermission } from '../../shared/plugins.ts'
import { documentPatch } from '../../shared/variables.ts'
import type { ChatCursor, ChatStore } from '../chats/store.ts'
import { DomainError } from '../i18n/index.ts'
import { variableChange } from '../variables/schema.ts'

const sdk = z.strictObject({ sdk: z.literal(true).optional() })
const token = z.string().max(256)
const replacement = z.strictObject({ token, values: z.unknown() })
const doc = z.union([
  replacement.extend({ scope: z.enum(['world', 'preset']) }),
  replacement.extend({ scope: z.literal('message'), id: z.number().int().positive() }),
])
const storage = z.union([
  z.strictObject({ token, patch: documentPatch }),
  replacement.extend({ scope: z.enum(['extension', 'script']) }),
])
const batch = z
  .array(variableChange.omit({ characterId: true }))
  .min(1)
  .max(64)
const table = z.strictObject({ values: z.unknown() })
type VariableOperation = Extract<
  DataPermission,
  `${'variables' | 'documents' | 'global' | 'characterVariables' | 'storage'}.${'read' | 'write'}`
>

// All scope owners come from the active session. A panel must not supply a world, character or plugin ID.
export function variableData(
  store: ChatStore,
  chat: ChatCursor,
  op: VariableOperation,
  args: unknown,
  permissions: ReadonlySet<DataPermission>,
  pluginId: string,
  signal: AbortSignal,
) {
  const vars = store.variables
  const docs = vars.documents
  const plugin = (script = false) => docs.plugin(script ? `${pluginId}/script` : pluginId, signal)
  switch (op) {
    case 'variables.read':
      if (sdk.parse(args).sdk) return { anchor: chat.leaf, values: vars.values(chat, null) }
      return vars
        .read(chat)
        .entries.filter((v) => v.characterId === null)
        .map(({ name, value }) => ({ name, value }))
    case 'variables.write':
      if (!Array.isArray(args)) return vars.replace(chat, null, table.parse(args).values).revision
      return vars.updateMany(
        chat,
        batch.parse(args).map((item) => ({ ...item, characterId: null })),
      ).revision
    case 'characterVariables.read':
    case 'characterVariables.write': {
      const actors = store.participants.summary(chat).filter((p) => p.controller === 'ai')
      const actor = actors.length === 1 ? actors[0]?.characterId : undefined
      if (op === 'characterVariables.read')
        return { anchor: chat.leaf, actor, values: actor ? vars.values(chat, actor) : null }
      if (!actor) throw new DomainError('AMBIGUOUS_PARTICIPANT')
      return vars.replace(chat, actor, table.parse(args).values).revision
    }
    case 'documents.read': {
      const { before } = z.strictObject({ before: z.number().int().positive().optional() }).parse(args)
      if (before && !permissions.has('messages.read')) throw new DomainError('PLUGIN_ACCESS_DENIED')
      const prefix = before ? store.timeline.publicPrefix(chat, before, true) : chat
      return {
        world: docs.read(chat, 'world'),
        preset: docs.read(chat, 'preset'),
        ...(permissions.has('messages.read') && { messages: docs.publicMessages(prefix, historyWindow) }),
      }
    }
    case 'documents.write': {
      const edit = doc.parse(args)
      if (edit.scope === 'message') {
        if (!permissions.has('messages.read')) throw new DomainError('PLUGIN_ACCESS_DENIED')
        store.timeline.actionMessage(chat, edit.id)
      }
      return docs.replace(chat, edit.scope, edit.token, edit.values, 'id' in edit ? edit.id : undefined).token
    }
    case 'global.read':
      return docs.read(chat, 'global')
    case 'global.write': {
      const edit = replacement.parse(args)
      return docs.replace(chat, 'global', edit.token, edit.values).token
    }
    case 'storage.read': {
      const extension = plugin().read(chat.worldId)
      return sdk.parse(args).sdk ? { extension, script: plugin(true).read(chat.worldId) } : extension
    }
    case 'storage.write': {
      const edit = storage.parse(args)
      return 'patch' in edit
        ? plugin().update(chat.worldId, edit.token, edit.patch).token
        : plugin(edit.scope === 'script').replace(chat.worldId, edit.token, edit.values).token
    }
  }
}
