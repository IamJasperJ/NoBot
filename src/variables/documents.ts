import type { DatabaseSync } from 'node:sqlite'
import {
  type DocumentPatch,
  documentPatch,
  type PublicScope,
  readPath,
  type VariableDocument,
  variableName,
} from '../../shared/variables.ts'
import { segments } from '../chats/branch-path.ts'
import type { ChatCursor } from '../chats/store.ts'
import { Conflict, DomainError } from '../i18n/index.ts'
import { defaultPreset } from '../prompt/preset.ts'
import { transaction } from '../storage/database.ts'
import { DEFAULT_WORLD_ID } from '../worlds/world.ts'
import { scopeMacros } from './macros.ts'

type Target = { scope: PublicScope | 'plugin'; owner: string; world: number | null; message: number | null }
function target(db: DatabaseSync, chat: ChatCursor, scope: PublicScope, at?: number): Target {
  if (at !== undefined && scope !== 'message') throw new DomainError('INVALID_VARIABLE')
  const world = scope === 'global' ? null : chat.worldId
  let owner = String(world ?? 'local')
  let message = null
  if (scope === 'message') {
    if (!chat.leaf) throw new DomainError('INVALID_VARIABLE')
    message = at ?? chat.leaf
    if (
      message !== chat.leaf &&
      !db
        .prepare(
          `${segments} SELECT 1 FROM messages WHERE id=$id AND chat_id=$chat AND EXISTS(SELECT 1 FROM selected WHERE $id BETWEEN first_id AND last_id)`,
        )
        .get({ id: message, world: chat.worldId, chat: chat.id, leaf: chat.leaf })
    )
      throw new DomainError('MESSAGE_NOT_FOUND')
    owner = String(message)
  }
  if (scope === 'preset') {
    const row = db
      .prepare(
        'SELECT coalesce(c.prompt_preset,w.prompt_preset) AS id FROM chats c JOIN worlds w ON c.world_id=w.id WHERE c.id=? AND w.id=?',
      )
      .get(chat.id, chat.worldId)
    if (!row) throw new DomainError('CHAT_NOT_FOUND')
    owner += `/${String(row.id ?? defaultPreset(chat.worldId))}`
  }
  return { scope, owner, world, message }
}
function read(db: DatabaseSync, { scope, owner }: Target): VariableDocument {
  const row = db.prepare('SELECT version,data FROM variable_documents WHERE scope=? AND owner=?').get(scope, owner)
  return { token: `${scope}/${owner}/${row?.version ?? 0}`, values: row ? JSON.parse(String(row.data)) : {} }
}
function update(db: DatabaseSync, ref: Target, token: string, input: DocumentPatch) {
  return transaction(db, () => {
    const data = read(db, ref)
    if (data.token !== token) throw new Conflict('CHAT_REVISION_CONFLICT')
    const patch = documentPatch.parse(input)
    if ('remove' in patch) delete data.values[patch.name]
    else data.values[patch.name] = patch.value
    const raw = JSON.stringify(data.values)
    if (raw.length > 64000 || Object.keys(data.values).length > 256) throw new DomainError('VARIABLE_LIMIT')
    db.prepare(`INSERT INTO variable_documents(scope,owner,world_id,message_id,version,data) VALUES(?,?,?,?,1,?)
    ON CONFLICT(scope,owner) DO UPDATE SET version=version+1,data=excluded.data`).run(
      ref.scope,
      ref.owner,
      ref.world,
      ref.message,
      raw,
    )
    return read(db, ref)
  })
}
export class VariableDocuments {
  private readonly db: DatabaseSync
  constructor(db: DatabaseSync) {
    this.db = db
  }
  read(chat: ChatCursor, scope: PublicScope, at?: number) {
    return read(this.db, target(this.db, chat, scope, at))
  }
  update(chat: ChatCursor, scope: PublicScope, token: string, patch: DocumentPatch, at?: number) {
    return update(this.db, target(this.db, chat, scope, at), token, patch)
  }
  plugin(id: string, signal: AbortSignal) {
    const ref = (world: number): Target => {
      signal.throwIfAborted()
      if (!Number.isSafeInteger(world) || world <= 0 || !this.db.prepare('SELECT 1 FROM worlds WHERE id=?').get(world))
        throw new DomainError('WORLD_NOT_FOUND')
      return { scope: 'plugin', owner: `${world}/${id}`, world, message: null }
    }
    return {
      read: (world: number) => read(this.db, ref(world)),
      update: (world: number, token: string, patch: DocumentPatch) => update(this.db, ref(world), token, patch),
    }
  }
}

// Named scopes are cached for one assembly. Only a custom world supplies defaults to chat variables.
export function scopedReader(db: DatabaseSync, chat: ChatCursor) {
  const cache = new Map<PublicScope, VariableDocument>()
  return (name: string, args: readonly string[]) => {
    const inherit = name === 'getvar' && chat.worldId !== DEFAULT_WORLD_ID
    const scope = inherit ? 'world' : scopeMacros.get(name)
    if (!scope || !variableName.safeParse(args[0]).success) return
    if (scope === 'message' && !chat.leaf) return ''
    if (!cache.has(scope)) cache.set(scope, read(db, target(db, chat, scope)))
    const data = cache.get(scope)!.values
    if (inherit && !Object.hasOwn(data, args[0]!)) return
    return readPath(data, args)
  }
}
