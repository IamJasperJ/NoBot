// 人设在每个世界可绑定一本世界书，角色绑定仍仅对发言角色生效。
export const personaBookSchema = `
  CREATE TABLE IF NOT EXISTS persona_lorebooks (
    world_id INTEGER NOT NULL,
    character_id TEXT NOT NULL REFERENCES characters(id) ON DELETE CASCADE,
    book_id TEXT NOT NULL,
    PRIMARY KEY(world_id,character_id),
    FOREIGN KEY(book_id,world_id) REFERENCES lorebooks(id,world_id) ON DELETE CASCADE
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS personas_by_book ON persona_lorebooks(book_id);
  CREATE TRIGGER IF NOT EXISTS unlink_persona_books AFTER DELETE ON world_characters
  BEGIN
    DELETE FROM persona_lorebooks WHERE world_id=OLD.world_id AND character_id=OLD.character_id;
  END;
`

export const bookSchema = `
  CREATE TABLE IF NOT EXISTS card_book_filters (
    world_id INTEGER NOT NULL REFERENCES worlds(id) ON DELETE CASCADE,
    character_id TEXT NOT NULL REFERENCES characters(id) ON DELETE CASCADE,
    bindings TEXT NOT NULL CHECK(json_valid(bindings) AND json_type(bindings)='array'),
    revision INTEGER NOT NULL CHECK(revision>0),
    PRIMARY KEY(world_id,character_id)
  ) STRICT, WITHOUT ROWID;
  CREATE TRIGGER IF NOT EXISTS unlink_card_filters AFTER DELETE ON world_characters
  BEGIN
    DELETE FROM card_book_filters WHERE world_id=OLD.world_id AND character_id=OLD.character_id;
  END;
  CREATE TABLE IF NOT EXISTS lorebooks (
    id TEXT PRIMARY KEY,
    world_id INTEGER NOT NULL REFERENCES worlds(id) ON DELETE CASCADE,
    name TEXT NOT NULL CHECK(length(trim(name)) BETWEEN 1 AND 120),
    description TEXT NOT NULL,
    metadata TEXT NOT NULL CHECK(json_valid(metadata) AND json_type(metadata)='object'),
    revision INTEGER NOT NULL CHECK(revision>0),
    updated_at INTEGER NOT NULL,
    UNIQUE(id,world_id)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS books_by_world ON lorebooks(world_id,updated_at DESC,id);
  CREATE INDEX IF NOT EXISTS books_by_name ON lorebooks(world_id,name);
  ${personaBookSchema}
  CREATE TABLE IF NOT EXISTS character_lorebooks (
    world_id INTEGER NOT NULL,
    character_id TEXT NOT NULL REFERENCES characters(id) ON DELETE CASCADE,
    book_id TEXT NOT NULL,
    PRIMARY KEY(world_id,character_id,book_id),
    FOREIGN KEY(book_id,world_id) REFERENCES lorebooks(id,world_id) ON DELETE CASCADE
  ) STRICT;
  CREATE INDEX IF NOT EXISTS characters_by_book ON character_lorebooks(book_id);
  CREATE TRIGGER IF NOT EXISTS unlink_character_books AFTER DELETE ON world_characters
  BEGIN
    DELETE FROM character_lorebooks WHERE world_id=OLD.world_id AND character_id=OLD.character_id;
  END;
  CREATE TABLE IF NOT EXISTS lorebook_sources (
    world_id INTEGER NOT NULL,
    book_id TEXT PRIMARY KEY,
    source TEXT NOT NULL,
    UNIQUE(world_id,source),
    FOREIGN KEY(book_id,world_id) REFERENCES lorebooks(id,world_id) ON DELETE CASCADE
  ) STRICT;
  CREATE TABLE IF NOT EXISTS book_entries (
    id TEXT PRIMARY KEY,
    book_id TEXT NOT NULL REFERENCES lorebooks(id) ON DELETE CASCADE,
    definition TEXT NOT NULL CHECK(json_valid(definition)),
    original TEXT CHECK(original IS NULL OR json_valid(original)),
    updated_at INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS lorebook_links (
    world_id INTEGER NOT NULL,
    chat_id INTEGER NOT NULL,
    book_id TEXT NOT NULL,
    PRIMARY KEY(chat_id,book_id),
    FOREIGN KEY(chat_id,world_id) REFERENCES chats(id,world_id) ON DELETE CASCADE,
    FOREIGN KEY(book_id,world_id) REFERENCES lorebooks(id,world_id) ON DELETE CASCADE
  ) STRICT;
  CREATE TABLE IF NOT EXISTS world_lorebooks (
    world_id INTEGER NOT NULL,
    book_id TEXT PRIMARY KEY,
    FOREIGN KEY(book_id,world_id) REFERENCES lorebooks(id,world_id) ON DELETE CASCADE
  ) STRICT;
  CREATE INDEX IF NOT EXISTS books_in_world ON world_lorebooks(world_id);
  -- A null chat_id selects the world. An empty entry_id targets book metadata. Other targets use entry UUIDs.
  CREATE TABLE IF NOT EXISTS lorebook_overrides (
    world_id INTEGER NOT NULL,
    chat_id INTEGER,
    book_id TEXT NOT NULL,
    entry_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('edit','add','hide')),
    patch TEXT NOT NULL CHECK(json_valid(patch) AND json_type(patch)='object'),
    updated_at INTEGER NOT NULL,
    CHECK(entry_id<>'' OR kind='edit'),
    FOREIGN KEY(book_id,world_id) REFERENCES lorebooks(id,world_id) ON DELETE CASCADE,
    FOREIGN KEY(chat_id,world_id) REFERENCES chats(id,world_id) ON DELETE CASCADE
  ) STRICT;
  CREATE UNIQUE INDEX IF NOT EXISTS book_override_target ON lorebook_overrides(book_id,entry_id,ifnull(chat_id,0));
  CREATE INDEX IF NOT EXISTS chat_book_overrides ON lorebook_overrides(chat_id,book_id,entry_id);
  CREATE INDEX IF NOT EXISTS links_by_book ON lorebook_links(book_id);
  CREATE INDEX IF NOT EXISTS entries_by_book ON book_entries(book_id);
  CREATE INDEX IF NOT EXISTS cards_with_books ON characters(id) WHERE json_type(definition,'$.characterBook')='object';
  -- Keep the source distinct from the optional audience link. Unlinking or deleting a book is durable.
  CREATE TABLE IF NOT EXISTS card_lorebooks (
    world_id INTEGER NOT NULL REFERENCES worlds(id) ON DELETE CASCADE,
    character_id TEXT NOT NULL REFERENCES characters(id) ON DELETE CASCADE,
    book_id TEXT UNIQUE REFERENCES lorebooks(id) ON DELETE SET NULL,
    fingerprint TEXT NOT NULL,
    original_budget INTEGER,
    skipped INTEGER NOT NULL,
    PRIMARY KEY(world_id,character_id)
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS books_by_card ON card_lorebooks(character_id);
  CREATE INDEX IF NOT EXISTS worlds_by_card ON world_characters(character_id,world_id);
  CREATE TRIGGER IF NOT EXISTS detach_card_book AFTER DELETE ON world_characters
  BEGIN
    DELETE FROM card_lorebooks WHERE world_id=OLD.world_id AND character_id=OLD.character_id;
  END;
  -- Unresolved foreign names never become public entries. Keep their edits across remapping.
  CREATE TABLE IF NOT EXISTS card_entry_filters (
    entry_id TEXT PRIMARY KEY REFERENCES book_entries(id) ON DELETE CASCADE,
    book_id TEXT NOT NULL REFERENCES lorebooks(id) ON DELETE CASCADE,
    rules TEXT NOT NULL CHECK(json_valid(rules) AND json_array_length(rules)>0),
    visibility TEXT CHECK(visibility IS NULL OR (json_valid(visibility) AND json_array_length(visibility)>0))
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS filters_by_book ON card_entry_filters(book_id,visibility IS NULL);
`
