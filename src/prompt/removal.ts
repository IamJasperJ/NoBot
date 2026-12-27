import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { ChatCursor } from '../chats/store.ts'
import type { HookBus } from '../hooks/bus.ts'
import { Conflict, DomainError } from '../i18n/index.ts'
import { transaction } from '../storage/database.ts'
import { builtins, defaultPreset } from './preset.ts'

export type PresetRef = { id: string; revision: number }
export type Replacement = { token: string; replacement: PresetRef | null }

export function verifyPreset(db: DatabaseSync, ref: PresetRef) {
  const revision = builtins.has(ref.id)
    ? 0
    : db.prepare('SELECT revision FROM prompt_presets WHERE id=?').get(ref.id)?.revision
  if (revision !== ref.revision) throw new Conflict('PROMPT_PRESET_CONFLICT')
}

export function presetImpact(db: DatabaseSync, id: string) {
  const preset = db
    .prepare("SELECT revision,json_extract(definition,'$.name') AS name FROM prompt_presets WHERE id=?")
    .get(id)
  if (!preset) throw new DomainError('PROMPT_PRESET_NOT_FOUND')
  const worlds = db
    .prepare('SELECT id FROM worlds WHERE prompt_preset=? ORDER BY id')
    .all(id)
    .map((w) => Number(w.id))
  // Start the inherited lookup at matching worlds, so unrelated chats never enter the scan.
  // The two sets are disjoint and ordered by the same indexes used to find them.
  const chats = db
    .prepare(`SELECT id,world_id,revision,active_leaf_id,sync_world_time,0 AS inherited
    FROM chats WHERE prompt_preset=?
    UNION ALL
    SELECT c.id,w.id AS world_id,c.revision,c.active_leaf_id,c.sync_world_time,1 AS inherited
    FROM worlds w CROSS JOIN chats c ON c.world_id=w.id AND c.prompt_preset IS NULL WHERE w.prompt_preset=?
    ORDER BY world_id,id`)
    .all(id, id)
    .map((row) => ({
      id: Number(row.id),
      worldId: Number(row.world_id),
      revision: Number(row.revision),
      leaf: row.active_leaf_id === null ? null : Number(row.active_leaf_id),
      syncWorldTime: !!row.sync_world_time,
      inherited: !!row.inherited,
    }))
  // Confirm the identities and kinds of the bindings, even if an edit left the totals unchanged.
  const bindings = chats.map((c) => [c.worldId, c.id, c.inherited])
  const token = createHash('sha256')
    .update(JSON.stringify([id, preset.revision, worlds, bindings]))
    .digest('hex')
  return {
    worlds,
    chats,
    preview: {
      name: String(preset.name),
      revision: Number(preset.revision),
      token,
      worlds: worlds.length,
      chats: chats.length,
      inherited: chats.filter((c) => c.inherited).length,
    },
  }
}

export function removePreset(
  db: DatabaseSync,
  hooks: HookBus | undefined,
  source: PresetRef,
  choice?: Replacement,
  assertIdle?: (chat: ChatCursor) => void,
) {
  transaction(db, () => {
    const { id, revision } = source
    const { preview, worlds, chats } = presetImpact(db, id)
    if (revision !== preview.revision) throw new Conflict('PROMPT_PRESET_CONFLICT')
    if (choice) {
      const { token, replacement } = choice
      if (token !== preview.token) throw new Conflict('PRESET_BINDINGS_CHANGED')
      if (replacement?.id === id) throw new DomainError('INVALID_PRESET_REPLACEMENT')
      if (replacement) verifyPreset(db, replacement)
      if (assertIdle) for (const chat of chats) assertIdle(chat)

      // Keep inheritance intact. A pinned chat remains pinned, including when resetting to built-ins.
      if (worlds.length) {
        const presetId = replacement?.id ?? null
        const changed = db
          .prepare('UPDATE worlds SET prompt_preset=?,updated_at=max(updated_at+1,?) WHERE prompt_preset=?')
          .run(presetId, Date.now(), id)
        if (changed.changes !== worlds.length) throw new Conflict('PRESET_BINDINGS_CHANGED')
        for (const worldId of worlds) hooks?.emit('preset.bound', { worldId, chatId: null, presetId })
      }
      // A bulk configuration change invalidates stale cursors without reordering the conversation list.
      const update = db.prepare('UPDATE chats SET prompt_preset=?,revision=revision+1 WHERE id=?')
      for (const { id: chatId, worldId, revision, leaf, inherited } of chats) {
        const presetId = inherited ? null : (replacement?.id ?? defaultPreset(worldId))
        if (!update.run(presetId, chatId).changes) throw new Conflict('PRESET_BINDINGS_CHANGED')
        if (!inherited) hooks?.emit('preset.bound', { worldId, chatId, presetId })
        hooks?.emit('chat.changed', { worldId, chatId, revision: revision + 1, leaf, change: 'configured' })
      }
    } else if (worlds.length || chats.length) {
      throw new Conflict('PROMPT_PRESET_IN_USE')
    }
    if (!db.prepare('DELETE FROM prompt_presets WHERE id=? AND revision=?').run(id, revision).changes)
      throw new Conflict('PROMPT_PRESET_CONFLICT')
    hooks?.emit('preset.changed', { worldId: null, presetId: id, change: 'deleted' })
  })
}
