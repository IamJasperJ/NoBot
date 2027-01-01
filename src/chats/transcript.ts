import type { DatabaseSync } from 'node:sqlite'
import type { Message } from '@earendil-works/pi-ai'
import { countMessage, prefetchMessages } from '../prompt/budget.ts'
import { type Calibration, localAllowance } from '../prompt/calibration.ts'
import type { TokenMeter } from '../prompt/token-counter.ts'
import type { Steps } from '../prompt/work.ts'
import { ancestors, visiblePathCount } from './branch-path.ts'
import { commandColumn } from './command-input.ts'
import { attachments, imageColumn } from './images.ts'
import { localReply, readSteps } from './message.ts'
import { withSpeaker } from './participant.ts'
import type { ChatCursor } from './store.ts'
import { fileColumn } from './text-files.ts'

export type HistoryRow = { id: number; visible: Message }
export interface HistoryWindow {
  // A prefix can be replaced independently of the configured message and token limits.
  remaining?: number
  project?: (page: HistoryRow[], offset: number, source?: HistorySource) => Steps<(Message | undefined)[]>
  whole?: boolean
  trackPositions?: boolean
  available: number
  calibration?: Calibration
  meter?: TokenMeter
  scanDepth: number
}

export interface HistorySource {
  ids: WeakMap<Message, number>
  commands?: WeakSet<Message>
  edited?: Set<number>
  offsets?: WeakMap<Message, number>
  loaded: number
  total: number
  limit: number | null
}

export function markCommand(source: HistorySource, message: Message) {
  source.commands ??= new WeakSet()
  source.commands.add(message)
}

export interface Transcript {
  source?: HistorySource
  messages: Message[]
  scan?: Message[]
  truncated: boolean
}

// Each page follows only the parent chain. A bounded recursive query also bounds pages of excluded comments.
// Between pages there is no live SQLite iterator or open transaction.
export const historyPageSize = 64
export function* transcriptPages(
  db: DatabaseSync,
  chat: ChatCursor,
  limit: number | null,
  mode: 'full' | 'visible',
  window?: HistoryWindow,
): Steps<Transcript> {
  const full = mode === 'full'
  const source: HistorySource | undefined = window
    ? { ids: new WeakMap(), offsets: window.trackPositions ? new WeakMap() : undefined, loaded: 0, total: 0, limit }
    : undefined
  if (chat.leaf === null || limit === 0) return { messages: [], truncated: false, source }
  const query = db.prepare(`${ancestors(historyPageSize)}
    SELECT m.id,m.parent_id,m.excluded,m.role,m.edited_at,${window ? commandColumn : '0 AS is_command'},
      CASE WHEN m.excluded=0 THEN m.content END AS content,
      m.created_at,m.speaker_id,m.speaker_name,${window ? fileColumn : 'NULL AS text_files'},${imageColumn} ${full ? ',s.transcript' : ''}
    FROM path CROSS JOIN messages m ON m.id=path.id
    ${full ? 'LEFT JOIN reply_steps s ON s.message_id=m.id AND m.excluded=0' : ''}
    WHERE m.chat_id=$chat LIMIT $size`)
  const messages: Message[] = []
  let visibleCount = 0
  const recent: Message[] = []
  let cursor: number | null = chat.leaf
  let measured = 0
  let remaining = window?.available ?? Infinity
  const configured = limit === null || limit < 0 ? Infinity : limit
  const count = Math.min(configured, window?.remaining ?? Infinity)
  const automatic = window && !window.whole && configured === Infinity
  const scanDepth = window?.scanDepth ?? 0
  let truncated = false
  while (cursor !== null) {
    const leaf: number = cursor
    cursor = null
    // Materialize only the unfinished part of the two windows before a counter can suspend.
    const needed = Math.max(truncated ? 0 : count - visibleCount, scanDepth - recent.length)
    const size = Math.min(historyPageSize, needed)
    const page: (HistoryRow & { parent: number | null; transcript: unknown })[] = []
    // Bound speculative projection work on long messages. Only the measured
    // output decides when to stop reading, even when every row gets shorter.
    const chunk = automatic && !truncated ? Math.min(65536, Math.max(1, remaining * 2)) : Infinity
    let chars = 0
    for (const row of query.iterate({ chat: chat.id, world: chat.worldId, leaf, size })) {
      cursor = row.parent_id === null ? null : Number(row.parent_id)
      if (row.excluded) continue
      const name = typeof row.speaker_name === 'string' ? row.speaker_name : undefined
      const speakerId = typeof row.speaker_id === 'string' ? row.speaker_id : undefined
      const content = String(row.content)
      const timestamp = Number(row.created_at)
      const visible = withSpeaker(
        row.role === 'user'
          ? {
              role: 'user',
              content,
              timestamp,
              ...attachments(row.image_ids),
              ...(row.text_files && { files: JSON.parse(String(row.text_files)) }),
            }
          : localReply(content, timestamp),
        name,
        speakerId,
      )
      if (source && row.edited_at !== null) {
        source.edited ??= new Set()
        source.edited.add(Number(row.id))
      }
      source?.ids.set(visible, Number(row.id))
      if (source && row.is_command) markCommand(source, visible)
      page.push({ id: Number(row.id), parent: cursor, visible, transcript: row.transcript })
      if (recent.length < scanDepth) recent.push(visible)
      chars += content.length + (typeof row.text_files === 'string' ? row.text_files.length : 0)
      if (chars >= chunk) break
    }
    if (!truncated) {
      const batch = page.length > count - visibleCount ? page.slice(0, count - visibleCount) : page
      const projected =
        !window?.whole && window?.project ? yield* window.project(batch, visibleCount, source) : undefined
      if (!window?.whole && window?.meter?.encoding)
        yield* prefetchMessages(projected ?? batch.map((row) => row.visible), window.meter)
      for (const [i, { id, visible, transcript, parent }] of page.entries()) {
        const finalIndex = messages.length
        if (full && visible.role === 'assistant') {
          const steps = readSteps(transcript)
          const { speakerName, speakerId } = visible as Message & { speakerName?: string; speakerId?: string }
          for (let j = steps.length - 1; j >= 0; j--) messages.push(withSpeaker(steps[j]!, speakerName, speakerId))
          if (source?.commands?.has(visible)) source.commands.add(messages[finalIndex]!)
        } else messages.push(visible)
        source?.offsets?.set(messages[finalIndex]!, visibleCount)
        source?.ids.set(messages[finalIndex]!, id)
        visibleCount++
        // An omitted row keeps its depth and identity but consumes no model budget.
        const sent = projected ? projected[i] : visible
        if (automatic && sent) {
          measured += yield* countMessage(sent, window.meter)
          remaining = localAllowance(window.available, window.meter, window.calibration) - measured
        }
        if (visibleCount >= count || (automatic && remaining <= 0 && (visibleCount > 1 || visible.role === 'user'))) {
          truncated = parent !== null
          break
        }
        if (window) yield
      }
    }
    if (truncated && recent.length >= scanDepth) break
    if (cursor !== null) yield
  }
  if (source) {
    source.loaded = visibleCount
    source.total = truncated ? visiblePathCount(db, chat) : visibleCount
    truncated = source.total > visibleCount
  }
  return {
    source,
    messages: messages.reverse(),
    scan: recent.length > visibleCount ? recent.reverse() : undefined,
    truncated,
  }
}

export { finish } from '../prompt/work.ts'
