import type { ProjectionSource } from '../regex/apply.ts'

export const commandInputSchema = `
  CREATE TABLE IF NOT EXISTS command_inputs (
    message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE
  ) STRICT;
`

// /send 只处理玩家正文，/ask 先处理命令正文。路由参数始终不参与替换。
export const commandColumn = `CASE WHEN m.role='user' THEN EXISTS(
  SELECT 1 FROM command_inputs ci WHERE ci.message_id=m.id
) ELSE m.kind IN ('narrator','character','comment') END AS is_command`

export function textSource(role: 'user' | 'assistant', command?: boolean): ProjectionSource {
  if (!command) return role
  return role === 'user' ? 'commandInput' : 'command'
}
