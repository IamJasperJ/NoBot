import { hash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { GenerationContext } from '../../shared/generation.ts'
import type { DialogueView } from '../../shared/prompt-channel.ts'
import type { ChatCursor } from '../chats/store.ts'

export type PromptState = NonNullable<GenerationContext['promptState']>
type Source = { id: number; text: string }
type Row = Source & { role: string }
type Edit = [number, number, string]

function target(state: PromptState) {
  return 'binding' in state
    ? { table: 'script_dialogue', column: 'binding', id: state.binding }
    : { table: 'prompt_dialogue', column: 'preset', id: state.preset }
}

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
  const { table, column, id } = target(state)
  db.prepare(`INSERT INTO ${table}(reply,input_id,previous_id,${column},plugin,revision,stamp,changes)
    VALUES(?,?,?,?,?,?,?,?)`).run(
    reply,
    user.id,
    assistant.id,
    id,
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

// 按父链判断可见相邻关系。完整恢复时，两个相邻节点的 ID 之间可以夹着其他分支。
function immediatelyAfter(child: string, parent: string) {
  return `(${child}.parent_id=${parent}.id OR EXISTS(
    WITH RECURSIVE path(id) AS (
      SELECT ${child}.parent_id UNION ALL
      SELECT m.parent_id FROM path CROSS JOIN messages m ON m.id=path.id
        WHERE m.chat_id=$destination AND m.excluded=1 AND m.id>${parent}.id
    ) SELECT 1 FROM path WHERE id=${parent}.id
  ))`
}

const registered = new WeakSet<DatabaseSync>()
export function copyDialogue(db: DatabaseSync, destination: number, source: { base: number } | { version: number }) {
  if (!registered.has(db)) {
    db.function('dialogue_stamp', { deterministic: true, directOnly: true }, (id, text, previous, context) =>
      stamp({ id: Number(id), text: String(text) }, { id: Number(previous), text: String(context) }),
    )
    registered.add(db)
  }
  const restoring = 'version' in source
  const ids = restoring
    ? 'SELECT source,dest FROM temp.restore_ids'
    : 'SELECT source, $base+ordinal AS dest FROM temp.fork_path'
  // 只读取映射中的回复。当前差量与归档差量互斥，版本失效后的副本不能再引用归档。
  const select = (
    table: string,
  ) => `SELECT f.dest AS target,d.reply,d.input_id,d.previous_id,d.preset,d.plugin,d.revision,d.stamp,d.changes
    FROM ids f CROSS JOIN ${table} d ON d.reply=f.source`
  const historical = restoring ? ` UNION ALL ${select('version_dialogue')} WHERE d.version>=$version` : ''
  db.prepare(`WITH ids AS NOT MATERIALIZED (${ids}), records AS (${select('prompt_dialogue')}${historical})
    INSERT INTO prompt_dialogue(reply,input_id,previous_id,preset,plugin,revision,stamp,changes)
    SELECT r.id,u.id,a.id,d.preset,d.plugin,d.revision,dialogue_stamp(u.id,u.content,a.id,a.content),d.changes
    FROM chats c JOIN worlds w ON w.id=c.world_id
    JOIN prompt_presets p ON p.id=coalesce(c.prompt_preset,w.prompt_preset)
    CROSS JOIN records d ON d.preset=p.id AND d.revision=p.revision
    CROSS JOIN ids i ON i.source=d.input_id
    CROSS JOIN ids b ON b.source=d.previous_id
    CROSS JOIN messages r ON r.id=d.target AND r.chat_id=c.id
    CROSS JOIN messages u ON u.id=i.dest AND u.chat_id=c.id
    CROSS JOIN messages a ON a.id=b.dest AND a.chat_id=c.id
    WHERE c.id=$destination AND r.role='assistant' AND u.role='user' AND a.role='assistant'
      AND r.excluded=0 AND u.excluded=0 AND a.excluded=0
      AND ${immediatelyAfter('r', 'u')} AND ${immediatelyAfter('u', 'a')}
      AND d.stamp=dialogue_stamp(i.source,u.content,b.source,a.content)`).run({ destination, ...source })
}

// 调用者传入的窗口已限定在本账号、本世界、本次重试或续写所选的路径。
export function restoreDialogue(db: DatabaseSync, rows: Row[], state: PromptState) {
  const reply = rows.at(-1)
  const user = rows.at(-2)
  const assistant = rows.at(-3)
  if (reply?.role !== 'assistant' || user?.role !== 'user' || assistant?.role !== 'assistant') return
  const { table, column, id } = target(state)
  const row = db
    .prepare(`SELECT stamp,changes FROM ${table}
      WHERE reply=? AND input_id=? AND previous_id=? AND ${column}=? AND plugin=? AND revision=?`)
    .get(reply.id, user.id, assistant.id, id, state.plugin, state.revision)
  if (!row || row.stamp !== stamp(user, assistant)) return
  const [u, a, extra] = JSON.parse(String(row.changes)) as [Edit, Edit, DialogueView['extra']]
  const dialogue = { user: apply(user.text, u), assistant: apply(assistant.text, a), ...(extra && { extra }) }
  return { dialogue, user: user.id, assistant: assistant.id }
}
