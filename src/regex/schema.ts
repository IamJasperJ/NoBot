export const regexSchema = `
  CREATE TABLE IF NOT EXISTS regex_rules (
    chat_id INTEGER PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,
    revision INTEGER NOT NULL CHECK(revision > 0),
    rules TEXT NOT NULL CHECK(json_valid(rules) AND json_type(rules)='array')
  ) STRICT;
  CREATE TABLE IF NOT EXISTS card_regex (
    chat_id INTEGER NOT NULL,
    character_id TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    enabled TEXT NOT NULL CHECK(json_valid(enabled) AND json_type(enabled)='array'),
    PRIMARY KEY(chat_id,character_id),
    FOREIGN KEY(chat_id,character_id) REFERENCES chat_participants(chat_id,character_id) ON DELETE CASCADE
  ) STRICT, WITHOUT ROWID;
`
