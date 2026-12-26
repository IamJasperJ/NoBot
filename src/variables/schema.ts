import { z } from 'zod'

// Initial values have no message anchor. Later changes belong to messages. Null deletes a key. Empty strings are valid.
export const variableSchema = `
  CREATE TABLE IF NOT EXISTS variable_settings (
    chat_id INTEGER PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,
    macros INTEGER NOT NULL CHECK(macros IN (0,1)),
    tools INTEGER NOT NULL CHECK(tools IN (0,1))
  ) STRICT;
  CREATE TABLE IF NOT EXISTS variable_changes (
    chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
    message_id INTEGER,
    character_id TEXT,
    name TEXT NOT NULL,
    value TEXT,
    generated INTEGER NOT NULL CHECK(generated IN (0,1)),
    FOREIGN KEY(chat_id,message_id) REFERENCES messages(chat_id,id) ON DELETE CASCADE,
    FOREIGN KEY(chat_id,character_id) REFERENCES chat_participants(chat_id,character_id) ON DELETE CASCADE
  ) STRICT;
  CREATE UNIQUE INDEX IF NOT EXISTS variable_at_message ON variable_changes(
    chat_id,coalesce(message_id,0),coalesce(character_id,''),name
  );
  CREATE INDEX IF NOT EXISTS variable_path ON variable_changes(chat_id,message_id);
  -- Editing or hiding text invalidates dependent automatic writes. Continuing a reply does not count as an edit.
  CREATE TRIGGER IF NOT EXISTS reset_variable_writes AFTER UPDATE OF edited_at,excluded ON messages
  WHEN (OLD.content<>NEW.content OR OLD.excluded<>NEW.excluded) AND EXISTS (
    SELECT 1 FROM variable_changes WHERE chat_id=NEW.chat_id AND message_id>=NEW.id AND generated
  )
  BEGIN
    DELETE FROM variable_changes WHERE chat_id=NEW.chat_id AND generated AND message_id IN (
      WITH RECURSIVE affected(id) AS (
        SELECT NEW.id UNION ALL SELECT m.id FROM messages m JOIN affected a ON m.parent_id=a.id WHERE m.chat_id=NEW.chat_id
      ) SELECT id FROM affected
    );
  END;
`

export const variableName = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[\p{L}\p{N}_.-]+$/u)
export const variableValue = z.string().max(4000)
export const variableChange = z.strictObject({
  characterId: z.string().uuid().nullable(),
  name: variableName,
  value: variableValue.nullable(),
})
export const variableSettings = z.strictObject({ macros: z.boolean(), tools: z.boolean() })
export type VariableChange = z.infer<typeof variableChange>
export type VariableSettings = z.infer<typeof variableSettings>
export type Variable = VariableChange & { value: string }
export type VariableView = VariableSettings & { entries: Variable[] }
