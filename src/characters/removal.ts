import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { applyRemoval, publishRemoval, type RemovalResult } from '../chats/removal.ts'
import { advanceChat } from '../chats/selection.ts'
import type { ChatCursor } from '../chats/store.ts'
import type { HookBus } from '../hooks/bus.ts'
import { Conflict, DomainError } from '../i18n/index.ts'
import { transaction } from '../storage/database.ts'
import { PreferenceStore } from '../storage/preferences.ts'

export type CardRemoval = { id: string; updatedAt: number; token: string; deleteDirect: boolean }

export function cardImpact(db: DatabaseSync, id: string) {
  const card = db.prepare('SELECT name,updated_at FROM characters WHERE id=?').get(id)
  if (!card) throw new DomainError('CHARACTER_NOT_FOUND')
  // Former members retain their bylines. Only direct chats with this card as the sole AI qualify for deletion.
  const chats = db
    .prepare(`SELECT c.id,c.world_id,c.active_leaf_id,c.sync_world_time,c.revision,p.id AS speaker,p.controller,
    g.chat_id IS NOT NULL OR (SELECT count(*) FROM chat_participants other WHERE other.chat_id=c.id
      AND other.controller='ai')>1 AS grouped
    FROM chat_participants p JOIN chats c ON c.id=p.chat_id LEFT JOIN group_chats g ON g.chat_id=c.id
    WHERE p.character_id=? ORDER BY c.id`)
    .all(id)
    .map((row) => ({
      cursor: {
        id: Number(row.id),
        worldId: Number(row.world_id),
        revision: Number(row.revision),
        syncWorldTime: !!row.sync_world_time,
        leaf: row.active_leaf_id === null ? null : Number(row.active_leaf_id),
      },
      speaker: String(row.speaker),
      grouped: !!row.grouped,
      direct: row.controller === 'ai' && !row.grouped,
    }))
  const worlds = db
    .prepare('SELECT world_id,revision FROM world_characters WHERE character_id=? ORDER BY world_id')
    .all(id)
  const links = db
    .prepare(`SELECT world_id,actor_id,player_id,revision FROM persona_links WHERE actor_id=? OR player_id=?
    ORDER BY world_id,actor_id`)
    .all(id, id)
  const candidates = db
    .prepare(`SELECT world_id,actor_id,group_id,player_id FROM persona_candidates WHERE actor_id=? OR player_id=?
      ORDER BY world_id,actor_id,group_id,position`)
    .all(id, id)
  const isDefault = new PreferenceStore(db).read().defaultPersona === id
  // Confirm against a digest of the roster, chat revisions and persona links without disclosing private chat data.
  const token = createHash('sha256')
    .update(JSON.stringify({ id, card, chats, worlds, links, candidates, isDefault }))
    .digest('hex')
  return {
    preview: {
      name: String(card.name),
      updatedAt: Number(card.updated_at),
      chats: chats.length,
      worlds: worlds.length,
      direct: chats.filter((c) => c.direct).length,
      token,
    },
    chats,
    worlds,
    links,
    isDefault,
  }
}

export function removeCard(db: DatabaseSync, request: CardRemoval) {
  return transaction(db, () => {
    const { id, updatedAt, token, deleteDirect } = request
    const { preview, chats, worlds, links, isDefault } = cardImpact(db, id)
    if (updatedAt !== preview.updatedAt || token !== preview.token) throw new Conflict('CARD_REMOVAL_CONFLICT')
    const deleted: RemovalResult[] = []
    const kept: ChatCursor[] = []
    const group = db.prepare('INSERT INTO group_chats(chat_id) VALUES(?) ON CONFLICT DO NOTHING')
    const retire = db.prepare('INSERT INTO retired_speakers(chat_id,id) VALUES(?,?)')
    for (const { cursor, speaker, direct, grouped } of chats) {
      if (deleteDirect && direct) {
        deleted.push(applyRemoval(db, cursor, { mode: 'chat' }, 'purge'))
      } else {
        if (grouped) group.run(cursor.id)
        retire.run(cursor.id, speaker)
        kept.push(advanceChat(db, cursor, cursor.leaf))
      }
    }
    // Keep bylines, text, shared variables and lore restrictions. Removing a member clears private state and grants.
    db.prepare('DELETE FROM chat_participants WHERE character_id=?').run(id)
    db.prepare('UPDATE persona_links SET player_id=NULL,revision=revision+1 WHERE player_id=?').run(id)
    db.prepare('DELETE FROM persona_links WHERE actor_id=?').run(id)
    db.prepare('DELETE FROM world_characters WHERE character_id=?').run(id)
    if (isDefault) new PreferenceStore(db).update({ defaultPersona: null })
    db.prepare('DELETE FROM characters WHERE id=?').run(id)
    return {
      deleted,
      kept,
      id,
      isDefault,
      worlds: worlds.map((w) => Number(w.world_id)),
      unbound: links
        .filter((l) => l.player_id === id)
        .map((l) => ({ worldId: Number(l.world_id), characterId: String(l.actor_id) })),
    }
  })
}

export type CardRemovalResult = ReturnType<typeof removeCard>

export function publishCardRemoval(hooks: HookBus, result: CardRemovalResult) {
  const { deleted, kept, id, worlds, unbound, isDefault } = result
  for (const chat of deleted) publishRemoval(hooks, { mode: 'chat' }, chat)
  for (const { id: chatId, worldId, revision, leaf } of kept)
    hooks.emit('chat.changed', { chatId, worldId, revision, leaf, change: 'participants' })
  for (const worldId of worlds) hooks.emit('cast.changed', { worldId, characterId: id, change: 'removed' })
  for (const link of unbound) hooks.emit('persona.changed', { ...link, personaId: null })
  if (isDefault) hooks.emit('preferences.changed', { worldId: null, change: 'updated' })
  hooks.emit('character.changed', { worldId: null, characterId: id, change: 'deleted' })
}
