// 同一版本内每条消息只保留第一次写入前的值。未改动的消息仍由原表提供。
// 只淘汰最旧的版本，较早的版本才能安全复用后续版本保存的旧值。
const capture = `
  INSERT INTO version_messages(version,chat_id,id,parent_id,role,kind,speaker_id,speaker_name,content,starred,
    excluded,created_at,edited_at,original,transcript,info,greeting,ensemble,command_input,images)
  SELECT v.id,OLD.chat_id,OLD.id,OLD.parent_id,OLD.role,OLD.kind,OLD.speaker_id,OLD.speaker_name,OLD.content,
    OLD.starred,OLD.excluded,OLD.created_at,OLD.edited_at,s.original,r.transcript,r.info,g.source,g.ensemble,
    EXISTS(SELECT 1 FROM command_inputs WHERE message_id=OLD.id),
    (SELECT json_group_array(image_id ORDER BY position) FROM message_images WHERE message_id=OLD.id)
  FROM chat_versions v
  LEFT JOIN message_sources s ON s.message_id=OLD.id
  LEFT JOIN reply_steps r ON r.message_id=OLD.id
  LEFT JOIN message_greetings g ON g.message_id=OLD.id
  WHERE v.id=(SELECT max(id) FROM chat_versions WHERE chat_id=OLD.chat_id) AND v.cutoff>=OLD.id
  ON CONFLICT DO NOTHING;
`

export const versionSchema = `
  CREATE TABLE IF NOT EXISTS chat_versions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    world_id INTEGER NOT NULL REFERENCES worlds(id) ON DELETE CASCADE,
    chat_id INTEGER NOT NULL,
    revision INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    reason TEXT NOT NULL,
    title TEXT NOT NULL,
    leaf INTEGER NOT NULL,
    cutoff INTEGER NOT NULL,
    preview TEXT NOT NULL,
    state TEXT NOT NULL CHECK(json_valid(state))
  ) STRICT;
  CREATE INDEX IF NOT EXISTS versions_by_chat ON chat_versions(chat_id,id);
  CREATE INDEX IF NOT EXISTS versions_by_world ON chat_versions(world_id,id);
  CREATE TABLE IF NOT EXISTS version_messages (
    version INTEGER NOT NULL REFERENCES chat_versions(id) ON DELETE CASCADE,
    chat_id INTEGER NOT NULL,
    id INTEGER NOT NULL,
    parent_id INTEGER,
    role TEXT NOT NULL,
    kind TEXT NOT NULL,
    speaker_id TEXT,
    speaker_name TEXT,
    content TEXT NOT NULL,
    starred INTEGER NOT NULL,
    excluded INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    edited_at INTEGER,
    original TEXT,
    transcript TEXT,
    info TEXT,
    greeting TEXT,
    ensemble INTEGER,
    command_input INTEGER NOT NULL,
    images TEXT NOT NULL,
    PRIMARY KEY(chat_id,id,version)
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS archived_by_version ON version_messages(version);
  CREATE TRIGGER IF NOT EXISTS archive_edited_message BEFORE UPDATE OF content,parent_id,excluded,starred ON messages
  BEGIN ${capture} END;
  CREATE TRIGGER IF NOT EXISTS archive_deleted_message BEFORE DELETE ON messages
  BEGIN ${capture} END;
`
