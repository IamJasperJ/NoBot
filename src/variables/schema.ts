import { z } from 'zod'
import { jsonValue, variableName } from '../../shared/variables.ts'

export { variableName }

// Initial values have no message anchor. Later changes belong to messages. Null deletes a key. Empty strings are valid.
export const variableSchema = `
  CREATE TABLE IF NOT EXISTS variable_documents (
    scope TEXT NOT NULL CHECK(scope IN ('global','world','preset','message','plugin')),
    owner TEXT NOT NULL,
    world_id INTEGER REFERENCES worlds(id) ON DELETE CASCADE,
    message_id INTEGER REFERENCES messages(id) ON DELETE CASCADE,
    version INTEGER NOT NULL,
    data TEXT NOT NULL CHECK(json_valid(data) AND json_type(data)='object'),
    PRIMARY KEY(scope,owner)
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS variable_documents_by_world ON variable_documents(world_id);
  CREATE INDEX IF NOT EXISTS variable_documents_by_message ON variable_documents(message_id);
  CREATE TRIGGER IF NOT EXISTS clear_preset_variables AFTER DELETE ON prompt_presets BEGIN
    DELETE FROM variable_documents WHERE scope='preset' AND owner=world_id||'/'||OLD.id;
  END;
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
  -- Plain text must remain distinct from structured values even when the text itself looks like JSON.
  CREATE TABLE IF NOT EXISTS variable_json (
    chat_id INTEGER NOT NULL,
    anchor INTEGER NOT NULL,
    actor TEXT NOT NULL,
    name TEXT NOT NULL,
    PRIMARY KEY(chat_id,anchor,actor,name)
  ) STRICT, WITHOUT ROWID;
  CREATE TRIGGER IF NOT EXISTS clear_variable_json AFTER DELETE ON variable_changes BEGIN
    DELETE FROM variable_json WHERE chat_id=OLD.chat_id AND anchor=coalesce(OLD.message_id,0)
      AND actor=coalesce(OLD.character_id,'') AND name=OLD.name;
  END;
  CREATE TRIGGER IF NOT EXISTS reset_variable_json AFTER UPDATE OF value ON variable_changes BEGIN
    DELETE FROM variable_json WHERE chat_id=OLD.chat_id AND anchor=coalesce(OLD.message_id,0)
      AND actor=coalesce(OLD.character_id,'') AND name=OLD.name;
  END;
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

export const variableValue = z.string().max(4000)
// Reject keys that would collapse when trimmed, rather than replacing a different key in a batch.
const exactName = z
  .string()
  .refine((name) => name === name.trim())
  .pipe(variableName)
export const variableTable = z
  .record(exactName, jsonValue)
  .refine((values) => Object.keys(values).length <= 256 && JSON.stringify(values).length <= 64000)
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
