// A plugin may remove only a book it created here and still exclusively controls.
// Any change outside that grant invalidates the revision permanently.
export const bookOwnerSchema = `
  CREATE TABLE IF NOT EXISTS plugin_book_owners (
    book_id TEXT PRIMARY KEY REFERENCES lorebooks(id) ON DELETE CASCADE,
    chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
    plugin TEXT NOT NULL,
    revision INTEGER NOT NULL
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS plugin_books_by_chat ON plugin_book_owners(chat_id);
`
