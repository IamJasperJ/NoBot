// Profiles own defaults. A chat always owns its live participants, overrides and dialogue.
export const groupSchema = `
  CREATE TABLE IF NOT EXISTS group_profiles (
    id TEXT PRIMARY KEY,
    world_id INTEGER NOT NULL REFERENCES worlds(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    description TEXT NOT NULL,
    mode TEXT NOT NULL,
    self_replies INTEGER NOT NULL CHECK(self_replies IN (0,1)),
    revision INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE(id,world_id)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS groups_by_world ON group_profiles(world_id,updated_at DESC,id DESC);
  CREATE TABLE IF NOT EXISTS group_details (
    group_id TEXT PRIMARY KEY REFERENCES group_profiles(id) ON DELETE CASCADE,
    avatar_id TEXT REFERENCES images(id),
    favorite INTEGER NOT NULL CHECK(favorite IN (0,1)),
    tags TEXT NOT NULL CHECK(json_valid(tags)),
    player_id TEXT REFERENCES characters(id) ON DELETE SET NULL,
    use_default INTEGER NOT NULL CHECK(use_default IN (0,1)),
    scene TEXT NOT NULL,
    generation TEXT NOT NULL CHECK(json_valid(generation))
  ) STRICT;
  CREATE INDEX IF NOT EXISTS groups_by_player ON group_details(player_id);
  CREATE TABLE IF NOT EXISTS chat_group_settings (
    chat_id INTEGER PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,
    generation TEXT NOT NULL CHECK(json_valid(generation))
  ) STRICT;
  CREATE TRIGGER IF NOT EXISTS group_player_removed BEFORE DELETE ON characters
  BEGIN
    UPDATE group_profiles SET revision=revision+1 WHERE id IN (SELECT group_id FROM group_details WHERE player_id=OLD.id);
  END;
  CREATE TRIGGER IF NOT EXISTS group_player_left BEFORE DELETE ON world_characters
  BEGIN
    UPDATE group_profiles SET revision=revision+1 WHERE world_id=OLD.world_id
      AND id IN (SELECT group_id FROM group_details WHERE player_id=OLD.character_id);
    UPDATE group_details SET player_id=NULL WHERE player_id=OLD.character_id
      AND group_id IN (SELECT id FROM group_profiles WHERE world_id=OLD.world_id);
  END;
  CREATE TABLE IF NOT EXISTS group_members (
    group_id TEXT NOT NULL REFERENCES group_profiles(id) ON DELETE CASCADE,
    character_id TEXT NOT NULL REFERENCES characters(id) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    muted INTEGER NOT NULL CHECK(muted IN (0,1)),
    PRIMARY KEY(group_id,character_id)
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS groups_by_member ON group_members(character_id,group_id);
  CREATE TABLE IF NOT EXISTS group_sessions (
    chat_id INTEGER PRIMARY KEY,
    world_id INTEGER NOT NULL,
    group_id TEXT NOT NULL,
    FOREIGN KEY(chat_id,world_id) REFERENCES chats(id,world_id) ON DELETE CASCADE,
    FOREIGN KEY(group_id,world_id) REFERENCES group_profiles(id,world_id) ON DELETE CASCADE
  ) STRICT;
  CREATE INDEX IF NOT EXISTS sessions_by_group ON group_sessions(group_id);
  CREATE TRIGGER IF NOT EXISTS retire_group_actor BEFORE DELETE ON characters
  BEGIN
    UPDATE group_profiles SET revision=revision+1
      WHERE id IN (SELECT group_id FROM group_members WHERE character_id=OLD.id);
  END;
  CREATE TRIGGER IF NOT EXISTS retire_world_group_actor BEFORE DELETE ON world_characters
  BEGIN
    UPDATE group_profiles SET revision=revision+1 WHERE world_id=OLD.world_id
      AND id IN (SELECT group_id FROM group_members WHERE character_id=OLD.character_id);
    DELETE FROM group_members WHERE character_id=OLD.character_id
      AND group_id IN (SELECT id FROM group_profiles WHERE world_id=OLD.world_id);
  END;
`
