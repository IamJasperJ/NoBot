import { hash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { GenerationContext } from '../../shared/generation.ts'
import type { DialogueView } from '../../shared/prompt-channel.ts'
import type { ChatCursor } from '../chats/store.ts'

export type PromptState = NonNullable<GenerationContext['promptState']>
type Row = { id: number; role: string; text: string }
type Edit = [number, number, string]

// 保存的只是同一轮中两条公开消息的差量。原文、注入内容、模型请求不进入这张表。
function edit(before: string, after: string): Edit {
  let head = 0
  let tail = 0
  const length = Math.min(before.length, after.length)
  while (head < length && before[head] === after[head]) head++
  while (tail < length - head && before.at(-1 - tail) === after.at(-1 - tail)) tail++
  return [head, before.length - tail, after.slice(head, after.length - tail)]
}
function apply(text: string, [head, end, insert]: Edit) {
  return text.slice(0, head) + insert + text.slice(end)
}
function stamp(user: Row, assistant: Row) {
  return hash('sha256', JSON.stringify([user.id, user.text, assistant.id, assistant.text]))
}

export function saveDialogue(db: DatabaseSync, chat: ChatCursor, reply: number, state: PromptState) {
  if (!state.dialogue) return
  const row = db
    .prepare(`SELECT u.id,u.content,a.id AS previous,a.content AS context
    FROM messages r JOIN messages u ON u.id=r.parent_id JOIN messages a ON a.id=u.parent_id
    WHERE r.id=? AND r.chat_id=? AND u.chat_id=r.chat_id AND a.chat_id=r.chat_id
      AND u.role='user' AND a.role='assistant' AND u.excluded=0 AND a.excluded=0`)
    .get(reply, chat.id)
  if (!row) return
  const user = { id: Number(row.id), text: String(row.content), role: 'user' }
  const assistant = { id: Number(row.previous), text: String(row.context), role: 'assistant' }
  db.prepare(`INSERT INTO prompt_dialogue(reply,input_id,previous_id,preset,plugin,revision,stamp,changes)
    VALUES(?,?,?,?,?,?,?,?)`).run(
    reply,
    user.id,
    assistant.id,
    state.preset,
    state.plugin,
    state.revision,
    stamp(user, assistant),
    JSON.stringify([
      edit(user.text, state.dialogue.user),
      edit(assistant.text, state.dialogue.assistant),
      state.dialogue.extra,
    ]),
  )
}

// 调用者传入的窗口已限定在本账号、本世界、本次重试或续写所选的路径。
export function restoreDialogue(db: DatabaseSync, rows: Row[], state: PromptState) {
  const reply = rows.at(-1)
  const user = rows.at(-2)
  const assistant = rows.at(-3)
  if (reply?.role !== 'assistant' || user?.role !== 'user' || assistant?.role !== 'assistant') return
  const row = db
    .prepare(`SELECT stamp,changes FROM prompt_dialogue
      WHERE reply=? AND input_id=? AND previous_id=? AND preset=? AND plugin=? AND revision=?`)
    .get(reply.id, user.id, assistant.id, state.preset, state.plugin, state.revision)
  if (!row || row.stamp !== stamp(user, assistant)) return
  const [u, a, extra] = JSON.parse(String(row.changes)) as [Edit, Edit, DialogueView['extra']]
  const dialogue = { user: apply(user.text, u), assistant: apply(assistant.text, a), ...(extra && { extra }) }
  return { dialogue, user: user.id, assistant: assistant.id }
}
