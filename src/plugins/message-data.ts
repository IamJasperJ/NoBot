import { z } from 'zod'
import { historyWindow } from '../../shared/generation.ts'
import type { DataPermission } from '../../shared/plugins.ts'
import { writableExtra } from '../chats/metadata.ts'
import type { ChatCursor, ChatStore } from '../chats/store.ts'
import { DomainError } from '../i18n/index.ts'
import { lineText, type ManualLine } from '../play/schema.ts'
import { variableTable } from '../variables/schema.ts'
import { worldRules } from '../worlds/world.ts'

const id = z.number().int().positive()
const request = z.strictObject({
  limit: id.max(historyWindow).default(128),
  through: id.optional(),
  before: id.optional(),
  outline: z.boolean().optional(),
  swipes: z.boolean().optional(),
})
const edit = z.strictObject({
  extra: writableExtra.optional(),
  id,
  text: z.string().min(1).max(80000).optional(),
  hide: z.literal(true).optional(),
  document: z.strictObject({ token: z.string().max(256), values: variableTable }).optional(),
})
const append = z.strictObject({
  extra: writableExtra.optional(),
  role: z.enum(['user', 'assistant', 'system']),
  name: z.string().min(1).max(256).optional(),
  text: lineText,
  hide: z.boolean().optional(),
  data: variableTable.optional(),
})
const changes = z.union([
  z.array(edit).min(1).max(12),
  z.strictObject({ append: z.array(append).min(1).max(12) }),
  z.strictObject({ delete: z.array(id).min(1).max(historyWindow) }),
  z.strictObject({ select: id, index: z.number().int().nonnegative(), extra: writableExtra.optional() }),
])

function invalid(): never {
  throw new DomainError('PLUGIN_DATA_INVALID')
}

function lineFor(cast: ReturnType<ChatStore['participants']['summary']>, line: z.infer<typeof append>): ManualLine {
  const { role, name, text } = line
  if (role === 'user') {
    if (name && name !== (cast.find((m) => m.controller === 'human')?.data.name ?? 'User')) invalid()
    return { kind: 'player', text }
  }
  if (role === 'system') {
    if (name && name !== 'Narrator') invalid()
    return { kind: 'narrator', text }
  }
  const actors = cast.filter((m) => m.controller === 'ai' && (!name || m.data.name === name))
  if (actors.length !== 1) throw new DomainError('AMBIGUOUS_PARTICIPANT')
  return { kind: 'character', text, target: actors[0]!.id }
}

export function messageData(
  store: ChatStore,
  chat: ChatCursor,
  op: 'messages.read' | 'messages.write',
  args: unknown,
  permissions: ReadonlySet<DataPermission>,
) {
  function requireAccess(key: DataPermission) {
    if (!permissions.has(key)) throw new DomainError('PLUGIN_ACCESS_DENIED')
  }
  requireAccess('messages.read')
  if (op === 'messages.read') {
    const { limit, through, before, outline, swipes } = request.parse(args)
    if (before && through) invalid()
    if (swipes) requireAccess('messages.swipes')
    const window = store.timeline.pluginHistory(chat, limit, before ?? through, {
      before: before !== undefined,
      swipes: swipes && worldRules(chat.worldId).allowBranches,
    })
    let earlier: string | undefined
    if (outline && window.start) {
      if (limit !== historyWindow) invalid()
      const rows = store.timeline.earlierRows(chat, window.messages[0]!.id, window.start)
      earlier = Array.from(rows, (row) => row.role).join('')
    }
    return {
      chatId: chat.id,
      ...(!before && !through && { navigation: store.navigation(chat) }),
      ...window,
      ...(earlier && { earlier }),
      ...(swipes && { swipes: true }),
      inheritWorld: !worldRules(chat.worldId).isDefault,
      members: store.participants
        .summary(chat)
        .filter((m) => m.controller !== null)
        .map((m) => ({
          name: m.data.name,
          muted: m.muted,
          role: m.controller === 'human' ? 'user' : 'assistant',
        })),
    }
  }

  // Stable IDs come from a revision-bound public window. Validate the active path before mutating the batch.
  requireAccess('messages.write')
  const batch = changes.parse(args)
  return store.transaction(() => {
    let current = chat
    if (Array.isArray(batch)) {
      if (new Set(batch.map((e) => e.id)).size !== batch.length) invalid()
      store.timeline.publicAnchors(
        chat,
        batch.map((e) => e.id),
      )
      const firstEdit = batch.find((item) => item.text || item.extra)
      if (firstEdit) store.beforeEdit(chat, firstEdit.id)
      for (const { id, text, hide, document, extra } of batch) {
        if (!text && !hide && !document && !extra) invalid()
        if (document) {
          requireAccess('documents.read')
          requireAccess('documents.write')
          store.variables.documents.replace(current, 'message', document.token, document.values, id)
        }
        if (text) current = store.edit(current, id, text, false).cursor
        if (extra) current = store.metadata.replaceExtra(current, id, extra)
        if (hide) current = store.play.visibility(current, id, true)
      }
    } else if ('append' in batch) {
      const cast = store.participants.summary(chat)
      for (const line of batch.append) {
        current = store.play.append(current, lineFor(cast, line), true).cursor
        const id = current.leaf!
        if (line.data) {
          requireAccess('documents.write')
          store.variables.documents.replace(current, 'message', `message/${id}/0`, line.data, id)
        }
        if (line.extra) current = store.metadata.replaceExtra(current, id, line.extra)
        if (line.hide) current = store.play.visibility(current, id, true)
      }
    } else if ('select' in batch) {
      requireAccess('messages.swipes')
      const target = store.timeline.publicSwipe(chat, batch.select, batch.index)
      if (batch.extra) store.beforeEdit(chat, batch.select)
      if (target !== batch.select) current = store.switchTo(chat, target, false).cursor
      if (batch.extra) current = store.metadata.replaceExtra(current, target, batch.extra)
    } else {
      requireAccess('messages.delete')
      if (new Set(batch.delete).size !== batch.delete.length) invalid()
      store.timeline.publicAnchors(chat, batch.delete)
      current = store.remove(chat, { mode: 'messages', ids: batch.delete })
    }
    return current.revision
  })
}
