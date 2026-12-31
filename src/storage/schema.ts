import type { DatabaseSync } from 'node:sqlite'
import { assetSchema } from '../characters/asset-schema.ts'
import { personaCandidateSchema } from '../characters/persona-candidates.ts'
import { clipSchema } from '../chats/clips.ts'
import { commandInputSchema } from '../chats/command-input.ts'
import { generatedImageSchema } from '../chats/generated-images.ts'
import { groupSchema } from '../chats/group-schema.ts'
import { illustrationSchema } from '../chats/illustrations.ts'
import { metadataSchema } from '../chats/metadata.ts'
import { versionSchema } from '../chats/version-schema.ts'
import { importReceiptSchema } from '../imports/tavern/receipts.ts'
import { bookIdentitySchema } from '../lore/book-identity.ts'
import { bookOwnerSchema } from '../lore/book-owners.ts'
import { bookSchema, personaBookSchema } from '../lore/book-schema.ts'
import { quickReplySchema } from '../play/quick-replies.ts'
import { receiptSchema, scriptDialogueSchema } from '../prompt/receipts.ts'
import { scriptSchema } from '../prompt/script-sources.ts'
import { globalRegexSchema } from '../regex/global.ts'
import { regexSchema } from '../regex/schema.ts'
import { variableSchema } from '../variables/schema.ts'
import { DEFAULT_WORLD_ID } from '../worlds/world.ts'
import { transaction } from './database.ts'
import { modelLibrarySchema } from './model-library.ts'

// Initialize the core tables and default world only in an empty database. Existing chats can add feature tables.
export function initializeChatDatabase(db: DatabaseSync) {
  db.exec('PRAGMA foreign_keys=ON')
  const populated = () =>
    db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' LIMIT 1").get()
  if (populated()) {
    const chatDatabase = db
      .prepare(`SELECT count(*) AS n FROM sqlite_schema WHERE type='table'
        AND name IN ('chats','chat_participants','worlds','prompt_presets','preferences')`)
      .get()
    if (chatDatabase?.n !== 5) return
    const speakers = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='retired_speakers'")
    if (speakers.get()) db.exec(additionalSchema)
    else
      transaction(db, () => {
        // Replace the byline check and record existing groups only when the database first gains historical speakers.
        if (speakers.get()) return
        db.exec('DROP TRIGGER IF EXISTS check_message_speaker')
        db.exec(additionalSchema)
        db.exec(`INSERT INTO group_chats(chat_id) SELECT chat_id FROM chat_participants
        WHERE controller='ai' OR (controller IS NULL AND position>0)
          GROUP BY chat_id HAVING count(*)>1 ON CONFLICT DO NOTHING`)
      })
    return
  }
  transaction(db, () => {
    if (populated()) return
    db.exec(schema)
    const now = Date.now()
    db.prepare('INSERT INTO worlds(id,name,selected,created_at,updated_at) VALUES(?,?,1,?,?)').run(
      DEFAULT_WORLD_ID,
      '默认世界',
      now,
      now,
    )
  })
}

// Lookup metadata by ID without reading overflow pages of large embedded books.
// Read indexes are derived from existing values and are safe to rebuild on a private snapshot.
const readIndexes = `
  CREATE INDEX IF NOT EXISTS addressable_messages_by_chat ON messages(chat_id,id) WHERE kind<>'comment';
  CREATE INDEX IF NOT EXISTS character_profile ON characters(
    id,updated_at,name,avatar,json_extract(definition,'$.v3.nickname')
  );
`

// 旧快照没有开场模板关联。仅补充空表，不按正文推断来源。
const greetingSchema = `
  CREATE TABLE IF NOT EXISTS message_greetings (
    message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
    source TEXT NOT NULL,
    ensemble INTEGER NOT NULL CHECK(ensemble IN (0,1))
  ) STRICT;
`

// 快照副本只补充可重建的索引和独立附表。已有表的定义仍须与新库逐一匹配。
const auxiliarySchema =
  `CREATE TABLE IF NOT EXISTS summary_reviews (
    message_id INTEGER PRIMARY KEY REFERENCES story_summaries(message_id) ON DELETE CASCADE
  ) STRICT;` +
  `CREATE TABLE IF NOT EXISTS plugin_profiles(
      plugin TEXT NOT NULL, id TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision>0),
      name TEXT COLLATE NOCASE NOT NULL, payload TEXT NOT NULL CHECK(json_valid(payload)),
      PRIMARY KEY(plugin,id), UNIQUE(plugin,name)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS plugin_profile_usage ON plugin_profiles(plugin,length(CAST(payload AS BLOB)),id);` +
  clipSchema +
  importReceiptSchema +
  readIndexes +
  personaCandidateSchema +
  greetingSchema +
  commandInputSchema +
  versionSchema +
  bookIdentitySchema +
  bookOwnerSchema +
  quickReplySchema +
  scriptSchema +
  scriptDialogueSchema +
  globalRegexSchema +
  metadataSchema
export const snapshotAdditions = auxiliarySchema + personaBookSchema

const additionalSchema = `
  ${modelLibrarySchema}
  ${illustrationSchema}
  ${generatedImageSchema}
  CREATE INDEX IF NOT EXISTS visible_messages_by_chat ON messages(chat_id,id) WHERE excluded=0;
  CREATE INDEX IF NOT EXISTS participants_by_character ON chat_participants(character_id,chat_id);
  CREATE TABLE IF NOT EXISTS group_chats (
    chat_id INTEGER PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE
  ) STRICT;
  CREATE TABLE IF NOT EXISTS retired_speakers (
    chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    PRIMARY KEY(chat_id,id)
  ) STRICT, WITHOUT ROWID;
  CREATE TRIGGER IF NOT EXISTS check_message_speaker BEFORE INSERT ON messages
  WHEN NEW.speaker_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM chat_participants WHERE id=NEW.speaker_id AND chat_id=NEW.chat_id
    UNION ALL SELECT 1 FROM retired_speakers WHERE chat_id=NEW.chat_id AND id=NEW.speaker_id
  )
  BEGIN
    SELECT RAISE(ABORT, 'The speaker does not belong to this chat.');
  END;
  CREATE TABLE IF NOT EXISTS message_sources (
    message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
    original TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS message_images (
    message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    position INTEGER NOT NULL CHECK(position>=0),
    image_id TEXT NOT NULL REFERENCES images(id),
    PRIMARY KEY(message_id,position)
  ) STRICT, WITHOUT ROWID;
  ${groupSchema}
  ${bookSchema}
  ${receiptSchema}
  ${auxiliarySchema}
  ${assetSchema}
  ${variableSchema}
  ${regexSchema}
  CREATE INDEX IF NOT EXISTS chats_by_preset ON chats(prompt_preset,world_id);
  CREATE INDEX IF NOT EXISTS worlds_by_preset ON worlds(prompt_preset) WHERE prompt_preset IS NOT NULL;
  CREATE TABLE IF NOT EXISTS preset_orders (
    preset_id TEXT PRIMARY KEY REFERENCES prompt_presets(id) ON DELETE CASCADE,
    profiles TEXT NOT NULL CHECK(json_valid(profiles) AND json_type(profiles)='object')
  ) STRICT;
  CREATE TABLE IF NOT EXISTS preset_scripts (
    preset_id TEXT NOT NULL REFERENCES prompt_presets(id) ON DELETE CASCADE,
    position INTEGER NOT NULL CHECK(position >= 0),
    name TEXT NOT NULL,
    content TEXT NOT NULL,
    PRIMARY KEY(preset_id,position)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS plugin_settings (
    id TEXT PRIMARY KEY,
    revision INTEGER NOT NULL CHECK(revision > 0),
    settings TEXT NOT NULL CHECK(json_valid(settings) AND json_type(settings) = 'object')
  ) STRICT;
  CREATE TABLE IF NOT EXISTS themes (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL COLLATE NOCASE UNIQUE CHECK(length(trim(name)) BETWEEN 1 AND 80),
    css TEXT NOT NULL,
    color_scheme TEXT NOT NULL CHECK(color_scheme IN ('dark','light')),
    revision INTEGER NOT NULL CHECK(revision > 0),
    updated_at INTEGER NOT NULL
  ) STRICT;
`

const schema = `
  -- Use nonreusable IDs for character cards and world identities, even after deleting the last row.
  CREATE TABLE characters (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL CHECK(length(trim(name)) > 0),
    avatar TEXT,
    definition TEXT NOT NULL CHECK(json_valid(definition) AND json_type(definition) = 'object'),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    archived_at INTEGER
  ) STRICT;
  CREATE INDEX character_names ON characters(name, id);
  CREATE INDEX character_catalog ON characters(
    updated_at DESC,id,name,avatar,archived_at,substr(json_extract(definition,'$.description'),1,140),json_extract(definition,'$.tags')
  );
  CREATE TABLE worlds (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE CHECK(length(trim(name)) > 0),
    description TEXT NOT NULL DEFAULT '',
    world_time TEXT,
    map_image TEXT,
    prompt_preset TEXT,
    selected INTEGER NOT NULL DEFAULT 0 CHECK(selected IN (0,1)),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    CHECK(id <> ${DEFAULT_WORLD_ID} OR world_time IS NULL)
  ) STRICT;
  CREATE UNIQUE INDEX selected_world ON worlds(selected) WHERE selected = 1;
  CREATE TABLE world_characters (
    world_id INTEGER NOT NULL REFERENCES worlds(id) CHECK(world_id <> ${DEFAULT_WORLD_ID}),
    character_id TEXT NOT NULL REFERENCES characters(id),
    overrides TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(overrides) AND json_type(overrides) = 'object'),
    revision INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (world_id, character_id)
  ) STRICT;
  CREATE TABLE persona_links(
    world_id INTEGER NOT NULL REFERENCES worlds(id) ON DELETE CASCADE,
    actor_id TEXT NOT NULL REFERENCES characters(id),
    player_id TEXT REFERENCES characters(id),
    revision INTEGER NOT NULL,
    PRIMARY KEY(world_id,actor_id),
    CHECK(actor_id<>player_id)
  ) STRICT, WITHOUT ROWID;
  CREATE TRIGGER forget_persona_link AFTER DELETE ON world_characters BEGIN
    DELETE FROM persona_links WHERE world_id=OLD.world_id AND (actor_id=OLD.character_id OR player_id=OLD.character_id);
  END;
  CREATE TRIGGER unbind_archived_persona AFTER UPDATE OF archived_at ON characters
  WHEN NEW.archived_at IS NOT NULL BEGIN
    UPDATE persona_links SET player_id=NULL,revision=revision+1 WHERE player_id=NEW.id;
  END;

  -- Chat participants and character overrides.
  CREATE TABLE chats (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    world_id INTEGER NOT NULL REFERENCES worlds(id),
    title TEXT NOT NULL,
    custom_title INTEGER NOT NULL DEFAULT 0 CHECK(custom_title IN (0,1)),
    pinned INTEGER NOT NULL DEFAULT 0 CHECK(pinned IN (0,1)),
    selected INTEGER NOT NULL DEFAULT 0 CHECK(selected IN (0,1)),
    active_leaf_id INTEGER,
    scene TEXT NOT NULL DEFAULT '',
    sync_world_time INTEGER NOT NULL DEFAULT 0 CHECK(sync_world_time IN (0,1) AND (world_id<>${DEFAULT_WORLD_ID} OR sync_world_time=0)),
    mode TEXT NOT NULL DEFAULT 'round' CHECK(mode IN ('round','all','manual','natural','pooled')),
    self_replies INTEGER NOT NULL DEFAULT 0 CHECK(self_replies IN (0,1)),
    model TEXT,
    prompt_preset TEXT,
    author_note TEXT CHECK(author_note IS NULL OR json_valid(author_note)),
    quick_replies TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(quick_replies)),
    revision INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    FOREIGN KEY (id, active_leaf_id) REFERENCES messages(chat_id, id)
  ) STRICT;
  CREATE UNIQUE INDEX current_chat ON chats(world_id) WHERE selected = 1;
  CREATE INDEX world_chats ON chats(world_id, updated_at DESC, id DESC);
  CREATE INDEX chat_sort ON chats(world_id, pinned DESC, updated_at DESC, id DESC);
  CREATE UNIQUE INDEX chat_in_world ON chats(id, world_id);
  CREATE TABLE chat_participants (
    id TEXT PRIMARY KEY,
    chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
    character_id TEXT NOT NULL REFERENCES characters(id),
    controller TEXT CHECK(controller IN ('human', 'ai')),
    overrides TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(overrides) AND json_type(overrides) = 'object'),
    position INTEGER NOT NULL DEFAULT 0,
    muted INTEGER NOT NULL DEFAULT 0 CHECK(muted IN (0,1)),
    UNIQUE(chat_id, character_id)
  ) STRICT;
  CREATE UNIQUE INDEX one_player ON chat_participants(chat_id) WHERE controller = 'human';
  CREATE INDEX cast_by_card ON chat_participants(character_id,chat_id) WHERE controller='ai';

  -- Each visible message occupies one node. Separate records preserve tool steps and raw replies.
  CREATE TABLE messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_id INTEGER NOT NULL REFERENCES chats(id),
    parent_id INTEGER,
    role TEXT NOT NULL CHECK(role IN ('user','assistant')),
    kind TEXT NOT NULL DEFAULT 'dialogue' CHECK(kind IN ('dialogue','player','character','narrator','comment')),
    speaker_id TEXT,
    speaker_name TEXT,
    content TEXT NOT NULL,
    starred INTEGER NOT NULL DEFAULT 0 CHECK(starred IN (0,1)),
    excluded INTEGER NOT NULL DEFAULT 0 CHECK(excluded IN (0,1) AND (kind<>'comment' OR excluded=1)),
    created_at INTEGER NOT NULL,
    edited_at INTEGER,
    UNIQUE (chat_id,id),
    FOREIGN KEY (chat_id,parent_id) REFERENCES messages(chat_id,id),
    CHECK(parent_id IS NULL OR parent_id<id)
  ) STRICT;
  CREATE INDEX message_children ON messages(chat_id, parent_id);
  CREATE INDEX starred_messages ON messages(chat_id, id DESC) WHERE starred = 1;
  CREATE TABLE reply_steps (
    message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
    transcript TEXT NOT NULL CHECK(json_valid(transcript)),
    info TEXT CHECK(info IS NULL OR json_valid(info))
  ) STRICT;

  -- Branch and turn indexes. Consecutive appends share a single segment start.
  CREATE TABLE message_turns (
    message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
    turn INTEGER NOT NULL
  ) STRICT;
  CREATE TRIGGER inherit_turn AFTER INSERT ON messages BEGIN
    INSERT INTO message_turns VALUES (
      NEW.id, coalesce((SELECT turn FROM message_turns WHERE message_id=NEW.parent_id),0)+(NEW.role='user')
    );
  END;
  CREATE TABLE story_segments (
    chat_id INTEGER NOT NULL,
    first_id INTEGER NOT NULL,
    PRIMARY KEY(chat_id,first_id),
    FOREIGN KEY(chat_id,first_id) REFERENCES messages(chat_id,id) ON DELETE CASCADE
  ) STRICT, WITHOUT ROWID;
  CREATE TRIGGER split_story_segment AFTER INSERT ON messages
  -- Adjacent IDs require no lookup. For gaps, check whether this chat has an intervening message.
  WHEN NEW.parent_id IS NULL OR (NEW.id<>NEW.parent_id+1 AND NEW.parent_id IS NOT (
    SELECT max(id) FROM messages WHERE chat_id=NEW.chat_id AND id<NEW.id
  ))
  BEGIN
    INSERT INTO story_segments VALUES (NEW.chat_id,NEW.id);
  END;
  CREATE TABLE checkpoints(
    id TEXT PRIMARY KEY, chat_id INTEGER NOT NULL, message_id INTEGER NOT NULL,
    name TEXT NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(chat_id,name),
    FOREIGN KEY(chat_id,message_id) REFERENCES messages(chat_id,id) ON DELETE CASCADE
  ) STRICT;
  CREATE INDEX checkpoint_source ON checkpoints(chat_id,message_id);
  CREATE TABLE story_summaries(
    chat_id INTEGER NOT NULL,message_id INTEGER NOT NULL PRIMARY KEY,
    text TEXT,updated_at INTEGER NOT NULL,
    FOREIGN KEY(chat_id,message_id) REFERENCES messages(chat_id,id) ON DELETE CASCADE
  ) STRICT;
  CREATE INDEX summary_by_chat ON story_summaries(chat_id,message_id DESC);
  CREATE TRIGGER review_summary AFTER UPDATE OF content,excluded ON messages
  WHEN (NEW.content<>OLD.content OR NEW.excluded<>OLD.excluded)
    AND EXISTS(SELECT 1 FROM story_summaries WHERE chat_id=NEW.chat_id AND message_id>=NEW.id)
  BEGIN
    DELETE FROM story_summaries WHERE message_id IN (
      WITH RECURSIVE affected(id) AS (
        SELECT NEW.id UNION ALL SELECT m.id FROM messages m JOIN affected a ON m.parent_id=a.id WHERE m.chat_id=NEW.chat_id
      ) SELECT id FROM affected
    );
  END;

  -- Lorebooks and prompt presets.
  CREATE TABLE lore (
    id TEXT PRIMARY KEY,
    world_id INTEGER NOT NULL REFERENCES worlds(id) ON DELETE CASCADE,
    chat_id INTEGER,
    definition TEXT NOT NULL CHECK(json_valid(definition)),
    updated_at INTEGER NOT NULL,
    FOREIGN KEY(chat_id,world_id) REFERENCES chats(id,world_id) ON DELETE CASCADE,
    CHECK (world_id <> ${DEFAULT_WORLD_ID} OR chat_id IS NOT NULL)
  ) STRICT;
  CREATE INDEX lore_scope ON lore(world_id,chat_id);
  CREATE TABLE prompt_presets (
    id TEXT PRIMARY KEY, revision INTEGER NOT NULL, definition TEXT NOT NULL CHECK(json_valid(definition))
  ) STRICT;
  CREATE TABLE lore_activations (
    message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
    turn INTEGER NOT NULL, entries TEXT NOT NULL CHECK(json_valid(entries))
  ) STRICT;
  CREATE TRIGGER reset_lore_effects AFTER UPDATE OF content,excluded ON messages
  WHEN (OLD.content<>NEW.content OR OLD.excluded<>NEW.excluded) AND EXISTS(SELECT 1 FROM lore_activations)
  BEGIN
    DELETE FROM lore_activations WHERE message_id IN (
      WITH RECURSIVE affected(id) AS (
        SELECT NEW.id UNION ALL SELECT m.id FROM messages m JOIN affected a ON m.parent_id=a.id WHERE m.chat_id=NEW.chat_id
      ) SELECT id FROM affected
    );
  END;

  -- Locations and discoverable objects.
  CREATE TABLE locations (
    chat_id INTEGER PRIMARY KEY,
    world_id INTEGER NOT NULL CHECK (world_id<>${DEFAULT_WORLD_ID}),
    name TEXT,
    x REAL NOT NULL CHECK(x BETWEEN 0 AND 100),
    y REAL NOT NULL CHECK(y BETWEEN 0 AND 100),
    description TEXT NOT NULL DEFAULT '',
    revision INTEGER NOT NULL DEFAULT 0,
    FOREIGN KEY(chat_id,world_id) REFERENCES chats(id,world_id) ON DELETE CASCADE
  ) STRICT;
  CREATE INDEX world_locations ON locations(world_id,chat_id);
  CREATE TRIGGER place_new_chat AFTER INSERT ON chats WHEN NEW.world_id<>${DEFAULT_WORLD_ID}
    BEGIN
      INSERT INTO locations(chat_id,world_id,x,y) VALUES (NEW.id,NEW.world_id,14+(NEW.id*31)%72,18+(NEW.id*17)%64);
    END;
  CREATE TABLE landmarks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_id INTEGER NOT NULL REFERENCES locations(chat_id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    x REAL NOT NULL,
    y REAL NOT NULL,
    detail TEXT NOT NULL,
    discovered_at INTEGER,
    required INTEGER NOT NULL DEFAULT 0,
    revision INTEGER NOT NULL DEFAULT 0
  ) STRICT;
  CREATE INDEX landmarks_by_location ON landmarks(chat_id);

  -- Settings and assets.
  CREATE TABLE preferences (
    id INTEGER PRIMARY KEY CHECK(id=1),
    settings TEXT NOT NULL CHECK(json_valid(settings))
  ) STRICT;
  CREATE TABLE images (
    id TEXT PRIMARY KEY,
    type TEXT NOT NULL,
    data BLOB NOT NULL
  ) STRICT;
  ${additionalSchema}
`
