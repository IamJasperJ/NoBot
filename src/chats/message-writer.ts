import type { DatabaseSync, StatementSync } from 'node:sqlite'
import type { HookBus } from '../hooks/bus.ts'
import type { MessageKind } from '../play/schema.ts'
import type { PromptStore } from '../prompt/store.ts'
import { packReply, type Reply } from './message.ts'
import type { ChatParticipant } from './participant.ts'
import type { ChatCursor } from './store.ts'

type Speaker = Pick<ChatParticipant, 'id' | 'characterId'> & { data: { name: string } }
type Line = {
  speaker?: Speaker
  name?: string
  kind?: MessageKind
  imported?: boolean
} & ({ role: 'user'; text: string; time: number } | ({ role: 'assistant' } & Pick<Reply, 'steps' | 'loreEffects'>))

// Manual messages, greetings and model replies share the same persistence and notification boundary.
export class MessageWriter {
  private readonly insert: StatementSync
  private readonly steps: StatementSync
  private readonly publicText: StatementSync
  private readonly hooks: HookBus
  private readonly prompts: PromptStore

  constructor(db: DatabaseSync, hooks: HookBus, prompts: PromptStore) {
    this.insert = db.prepare(`INSERT INTO messages
      (chat_id,parent_id,role,content,created_at,speaker_id,speaker_name,kind,excluded)
      VALUES (?,?,?,?,?,?,?,?,?)`)
    this.steps = db.prepare('INSERT INTO reply_steps(message_id,transcript,info) VALUES(?,?,?)')
    this.publicText = db.prepare('SELECT content FROM messages WHERE chat_id=? AND id=? AND excluded=0')
    this.hooks = hooks
    this.prompts = prompts
  }

  save(chat: ChatCursor, parentId: number | null, line: Line) {
    const { speaker, kind = 'dialogue', role } = line
    const packed = line.role === 'assistant' ? packReply(line.steps) : line
    const { text, time } = packed
    const name = line.name ?? speaker?.data.name ?? null
    const row = this.insert.run(
      chat.id,
      parentId,
      role,
      text,
      time,
      speaker?.id ?? null,
      name,
      kind,
      Number(kind === 'comment'),
    )
    const messageId = Number(row.lastInsertRowid)
    if ('transcript' in packed) this.steps.run(messageId, packed.transcript, packed.info)
    if (line.role === 'assistant' && line.loreEffects) this.prompts.record(messageId, line.loreEffects)
    // Do not replay imported history or expose private comments to message observers.
    if (!line.imported && kind !== 'comment' && this.hooks.has('message.saved')) {
      const scope = { worldId: chat.worldId, chatId: chat.id, characterId: speaker?.characterId ?? null }
      this.hooks.publish('message.saved', scope, () => {
        // Another operation in this transaction may have edited, hidden or removed the message.
        const row = this.publicText.get(scope.chatId, messageId)
        if (!row) return
        return { ...scope, messageId, parentId, role, kind, text: String(row.content) }
      })
    }
    return messageId
  }
}
