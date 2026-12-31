import type { DatabaseSync } from 'node:sqlite'
import type { Roster } from '../chats/group.ts'
import type { HookBus } from '../hooks/bus.ts'
import { Conflict, DomainError } from '../i18n/index.ts'
import { transaction } from '../storage/database.ts'
import { DEFAULT_WORLD_ID } from '../worlds/world.ts'
import { candidateIds, candidates, saveCandidates } from './persona-candidates.ts'

export type NewRoster = Omit<Roster, 'player'> & { player?: string | null }

export class PersonaStore {
  private db: DatabaseSync
  private readonly hooks?: HookBus

  constructor(db: DatabaseSync, hooks?: HookBus) {
    this.db = db
    this.hooks = hooks
  }

  private available(worldId: number, id: string) {
    return Boolean(
      this.db
        .prepare(`SELECT 1 FROM characters c WHERE c.id=$id AND c.archived_at IS NULL
      AND ($world=${DEFAULT_WORLD_ID} OR EXISTS(
        SELECT 1 FROM world_characters WHERE world_id=$world AND character_id=c.id))`)
        .get({ world: worldId, id }),
    )
  }

  get(worldId: number, actor: string) {
    if (!this.available(worldId, actor)) throw new DomainError('WORLD_CHARACTER_UNAVAILABLE')
    const row = this.db
      .prepare('SELECT player_id,revision FROM persona_links WHERE world_id=? AND actor_id=?')
      .get(worldId, actor)
    return {
      player: row?.player_id ? String(row.player_id) : null,
      revision: Number(row?.revision ?? 0),
      candidates: candidates(this.db, worldId, { actor }),
    }
  }

  bind(worldId: number, actor: string, player: string | null, revision: number, choices?: string[]) {
    return transaction(this.db, () => {
      const current = this.get(worldId, actor)
      if (current.revision !== revision) throw new Conflict('PERSONA_BINDING_CONFLICT')
      if (player !== null && (player === actor || !this.available(worldId, player)))
        throw new DomainError('INVALID_PERSONA_BINDING')
      this.db
        .prepare(`INSERT INTO persona_links VALUES(?,?,?,1)
        ON CONFLICT(world_id,actor_id) DO UPDATE SET player_id=excluded.player_id,revision=revision+1`)
        .run(worldId, actor, player)
      const ids = choices === undefined ? current.candidates.filter((id) => id !== player) : candidateIds.parse(choices)
      saveCandidates(this.db, worldId, { actor }, ids, [actor], player)
      this.hooks?.emit('persona.changed', { worldId, characterId: actor, personaId: player })
      return { player, revision: revision + 1, candidates: ids }
    })
  }

  opening(worldId: number, actor: string, fallback: string | null) {
    const { player, candidates } = this.get(worldId, actor)
    const inherited = fallback && actor !== fallback && this.available(worldId, fallback) ? fallback : null
    return { player: player ?? inherited, candidates }
  }

  // Group chats skip individual persona bindings. A global default must still belong to the current world.
  resolve(worldId: number, actors: string[], fallback: string | null) {
    const actor = actors.length === 1 ? actors[0] : undefined
    if (actor) return this.opening(worldId, actor, fallback).player
    return fallback && !actors.includes(fallback) && this.available(worldId, fallback) ? fallback : null
  }
}
