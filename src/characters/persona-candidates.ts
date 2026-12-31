import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { DomainError } from '../i18n/index.ts'
import { DEFAULT_WORLD_ID } from '../worlds/world.ts'

export const candidateIds = z.array(z.string().uuid()).max(100)
type Owner = { actor: string } | { group: string }

// Both owners use their existing revision as the concurrency guard for candidate edits.
function unlink(player: string, scope = '1') {
  const ids = `FROM persona_candidates WHERE player_id=${player} AND ${scope}`
  return `
    UPDATE persona_links SET revision=revision+1 WHERE (world_id,actor_id) IN (SELECT world_id,actor_id ${ids});
    UPDATE group_profiles SET revision=revision+1 WHERE id IN (SELECT group_id ${ids});
    DELETE ${ids};
  `
}

export const personaCandidateSchema = `
  CREATE TABLE IF NOT EXISTS persona_candidates (
    world_id INTEGER NOT NULL REFERENCES worlds(id) ON DELETE CASCADE,
    actor_id TEXT REFERENCES characters(id) ON DELETE CASCADE,
    group_id TEXT,
    player_id TEXT NOT NULL REFERENCES characters(id),
    position INTEGER NOT NULL CHECK(position>=0),
    CHECK((actor_id IS NULL) <> (group_id IS NULL)),
    CHECK(actor_id <> player_id),
    FOREIGN KEY(group_id, world_id) REFERENCES group_profiles(id, world_id) ON DELETE CASCADE,
    UNIQUE(world_id,actor_id,player_id),
    UNIQUE(group_id,player_id)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS persona_candidate_player ON persona_candidates(player_id,world_id);
  CREATE TRIGGER IF NOT EXISTS persona_candidate_archived BEFORE UPDATE OF archived_at ON characters
  WHEN NEW.archived_at IS NOT NULL BEGIN
    ${unlink('OLD.id')}
  END;
  CREATE TRIGGER IF NOT EXISTS persona_candidate_removed BEFORE DELETE ON characters BEGIN
    ${unlink('OLD.id')}
  END;
  CREATE TRIGGER IF NOT EXISTS persona_candidate_departed BEFORE DELETE ON world_characters BEGIN
    ${unlink('OLD.character_id', 'world_id=OLD.world_id')}
    DELETE FROM persona_candidates WHERE world_id=OLD.world_id AND actor_id=OLD.character_id;
    UPDATE persona_links SET player_id=NULL,revision=revision+1
      WHERE world_id=OLD.world_id AND player_id=OLD.character_id;
  END;
`

function target(owner: Owner) {
  return 'actor' in owner ? (['actor_id', owner.actor] as const) : (['group_id', owner.group] as const)
}

export function candidates(db: DatabaseSync, world: number, owner: Owner) {
  const [field, id] = target(owner)
  return db
    .prepare(`SELECT player_id FROM persona_candidates WHERE world_id=? AND ${field}=? ORDER BY position`)
    .all(world, id)
    .map((row) => String(row.player_id))
}

export function saveCandidates(
  db: DatabaseSync,
  world: number,
  owner: Owner,
  players: string[],
  actors: string[],
  primary?: string | null,
) {
  const [field, id] = target(owner)
  if (players.length) {
    const available = db
      .prepare(`SELECT count(*) AS n FROM characters c WHERE archived_at IS NULL
        AND c.id IN (SELECT value FROM json_each($players))
        AND ($world=$default OR EXISTS(SELECT 1 FROM world_characters WHERE character_id=c.id AND world_id=$world))`)
      .get({ world, default: DEFAULT_WORLD_ID, players: JSON.stringify(players) })
    if (available?.n !== players.length || players.some((p) => actors.includes(p) || p === primary))
      throw new DomainError('INVALID_PERSONA_BINDING')
  }
  db.prepare(`DELETE FROM persona_candidates WHERE world_id=? AND ${field}=?`).run(world, id)
  if (players.length)
    db.prepare(`INSERT INTO persona_candidates(world_id,${field},player_id,position)
      SELECT ?,?,value,key FROM json_each(?)`).run(world, id, JSON.stringify(players))
}
