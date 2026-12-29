import { hash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { GenerationContext } from '../../shared/generation.ts'
import type { DialogueView } from '../../shared/prompt-channel.ts'
import type { ChatCursor } from '../chats/store.ts'

export type PromptState = NonNullable<GenerationContext['promptState']>
type Source = { id: number; text: string }
type Row = Source & { role: string }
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
function stamp(user: Source, assistant: Source) {
  return hash('sha256', JSON.stringify([user.id, user.text, assistant.id, assistant.text]))
}

export function saveDialogue(db: DatabaseSync, chat: ChatCursor, reply: number, state: PromptState) {
  if (!state.dialogue) return
  // 插件看到的是公开路径。沿父指针找到最近两条可见消息，避免读取批注、隐藏正文或其他备选。
  const [input, previous] = db
    .prepare(`WITH RECURSIVE trail(id,parent_id,visible,depth) AS (
      SELECT id,parent_id,0,0 FROM messages WHERE id=$reply AND chat_id=$chat
        AND role='assistant' AND excluded=0 AND kind<>'comment'
      UNION ALL
      SELECT m.id,m.parent_id,m.excluded=0 AND m.kind<>'comment',
        t.depth+(m.excluded=0 AND m.kind<>'comment')
      FROM trail t CROSS JOIN messages m ON m.id=t.parent_id AND m.chat_id=$chat WHERE t.depth<2
    )
    SELECT m.id,m.role,m.content FROM trail t CROSS JOIN messages m ON m.id=t.id WHERE t.visible ORDER BY t.depth`)
    .all({ reply, chat: chat.id })
  if (input?.role !== 'user' || previous?.role !== 'assistant') return
  const user = { id: Number(input.id), text: String(input.content) }
  const assistant = { id: Number(previous.id), text: String(previous.content) }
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

// 复制后的 ID 连续递增。只在三个来源仍然是相邻的公开消息时，才将原差量绑定到新路径。
const registered = new WeakSet<DatabaseSync>()
export function copyDialogue(db: DatabaseSync, destination: number, base: number) {
  if (!registered.has(db)) {
    db.function('dialogue_stamp', { deterministic: true, directOnly: true }, (id, text, previous, context) =>
      stamp({ id: Number(id), text: String(text) }, { id: Number(previous), text: String(context) }),
    )
    registered.add(db)
  }
  db.prepare(`INSERT INTO prompt_dialogue(reply,input_id,previous_id,preset,plugin,revision,stamp,changes)
    SELECT r.id,u.id,a.id,d.preset,d.plugin,d.revision,dialogue_stamp(u.id,u.content,a.id,a.content),d.changes
    FROM chats c JOIN worlds w ON w.id=c.world_id
    JOIN prompt_presets p ON p.id=coalesce(c.prompt_preset,w.prompt_preset)
    CROSS JOIN temp.fork_path f
    CROSS JOIN prompt_dialogue d ON d.reply=f.source AND d.preset=p.id AND d.revision=p.revision
    CROSS JOIN messages r ON r.id=$base+f.ordinal AND r.chat_id=c.id
    CROSS JOIN temp.fork_path i ON i.source=d.input_id AND i.ordinal<f.ordinal
    CROSS JOIN temp.fork_path b ON b.source=d.previous_id AND b.ordinal<i.ordinal
    CROSS JOIN messages u ON u.id=$base+i.ordinal AND u.chat_id=c.id
    CROSS JOIN messages a ON a.id=$base+b.ordinal AND a.chat_id=c.id
    WHERE c.id=$destination AND r.role='assistant' AND u.role='user' AND a.role='assistant'
      AND r.excluded=0 AND u.excluded=0 AND a.excluded=0
      AND r.kind<>'comment' AND u.kind<>'comment' AND a.kind<>'comment'
      AND NOT EXISTS(SELECT 1 FROM messages x WHERE x.chat_id=c.id AND x.id>a.id AND x.id<r.id
        AND x.id<>u.id AND x.excluded=0 AND x.kind<>'comment')
      AND d.stamp=dialogue_stamp(i.source,u.content,b.source,a.content)`).run({ destination, base })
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
