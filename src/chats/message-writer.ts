import type { DatabaseSync, StatementSync } from 'node:sqlite'
import type { HookBus } from '../hooks/bus.ts'
import type { MessageKind } from '../play/schema.ts'
import type { PromptStore } from '../prompt/store.ts'
import { galleryWriter, type ImportedGallery } from './illustrations.ts'
import { MessageImages } from './images.ts'
import { packReply, type Reply } from './message.ts'
import type { MessageMetadata } from './metadata.ts'
import type { ChatParticipant } from './participant.ts'
import type { ChatCursor } from './store.ts'

type Speaker = Pick<ChatParticipant, 'id' | 'characterId'> & { data: { name: string } }
type Line = {
  speaker?: Speaker
  name?: string
  kind?: MessageKind
  imported?: boolean
  gallery?: ImportedGallery
  metadata?: MessageMetadata
  excluded?: boolean
  original?: string
} & (
  | { role: 'user'; text: string; time: number; images?: string[] }
  | ({ role: 'assistant' } & Pick<Reply, 'steps' | 'loreEffects'>)
)

// Manual messages, greetings and model replies share the same persistence and notification boundary.
export class MessageWriter {
  readonly images: MessageImages
  private readonly saveGallery
  private readonly insert: StatementSync
  private readonly steps: StatementSync
  private readonly setSource: StatementSync
  private readonly clearSource: StatementSync
  private readonly metadata: StatementSync
  private readonly publicText: StatementSync
  private readonly hooks: HookBus
  private readonly prompts: PromptStore

  constructor(db: DatabaseSync, hooks: HookBus, prompts: PromptStore) {
    this.saveGallery = galleryWriter(db)
    this.images = new MessageImages(db)
    this.insert = db.prepare(`INSERT INTO messages
      (chat_id,parent_id,role,content,created_at,speaker_id,speaker_name,kind,excluded)
      VALUES (?,?,?,?,?,?,?,?,?)`)
    this.setSource = db.prepare(`INSERT INTO message_sources(message_id,original) VALUES(?,?)
      ON CONFLICT(message_id) DO UPDATE SET original=excluded.original`)
    this.clearSource = db.prepare('DELETE FROM message_sources WHERE message_id=?')
    this.steps = db.prepare('INSERT INTO reply_steps(message_id,transcript,info) VALUES(?,?,?)')
    this.metadata = db.prepare('INSERT INTO message_metadata VALUES(?,?)')
    this.publicText = db.prepare('SELECT content FROM messages WHERE chat_id=? AND id=? AND excluded=0')
    this.hooks = hooks
    this.prompts = prompts
  }

  updateSource(messageId: number, original: string | undefined) {
    if (original === undefined) this.clearSource.run(messageId)
    else this.setSource.run(messageId, original)
  }

  save(chat: ChatCursor, parentId: number | null, line: Line) {
    const { speaker, kind = 'dialogue', role } = line
    const gallery = line.imported && line.gallery?.urls.length ? line.gallery : undefined
    const packed = line.role === 'assistant' ? packReply(line.steps, !!gallery) : line
    const { text, time } = packed
    // Display-only media has no model transcript until a caption is written and unhidden.
    const presentationOnly =
      !!gallery &&
      !text.trim() &&
      !(line.role === 'user' && (line.images?.length || line.metadata?.nobot_files?.some((f) => !f.excluded)))
    const name = line.name ?? speaker?.data.name ?? null
    const row = this.insert.run(
      chat.id,
      parentId,
      role,
      presentationOnly ? '' : text,
      time,
      speaker?.id ?? null,
      name,
      kind,
      Number(kind === 'comment' || line.excluded === true || presentationOnly),
    )
    const messageId = Number(row.lastInsertRowid)
    if (line.original !== undefined && line.original !== text) this.updateSource(messageId, line.original)
    if (line.metadata) this.metadata.run(messageId, JSON.stringify(line.metadata))
    const images = line.role === 'user' ? line.images : undefined
    if (images) this.images.save(messageId, images)
    if (gallery) this.saveGallery(messageId, gallery)
    if ('transcript' in packed) this.steps.run(messageId, packed.transcript, packed.info)
    if (line.role === 'assistant' && line.loreEffects) this.prompts.record(messageId, line.loreEffects)
    // Do not replay imported history or expose private comments to message observers.
    if (!line.imported && kind !== 'comment' && this.hooks.has('message.saved')) {
      const scope = { worldId: chat.worldId, chatId: chat.id, characterId: speaker?.characterId ?? null }
      this.hooks.publish('message.saved', scope, () => {
        // Another operation in this transaction may have edited, hidden or removed the message.
        const row = this.publicText.get(scope.chatId, messageId)
        if (!row) return
        return {
          ...scope,
          messageId,
          parentId,
          role,
          kind,
          text: String(row.content),
          ...(images && { images: Object.freeze([...images]) }),
        }
      })
    }
    return messageId
  }
}
