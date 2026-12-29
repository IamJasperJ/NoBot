import type { DatabaseSync } from 'node:sqlite'
import type { Message } from '@earendil-works/pi-ai'
import { countMessage } from '../prompt/budget.ts'
import type { TokenMeter } from '../prompt/token-counter.ts'
import type { Steps } from '../prompt/work.ts'
import { ancestors } from './branch-path.ts'
import { attachments, imageColumn } from './images.ts'
import { localReply, readSteps } from './message.ts'
import { withSpeaker } from './participant.ts'
import type { ChatCursor } from './store.ts'

export interface HistoryWindow {
  available: number
  meter?: TokenMeter
  scanDepth: number
}

export interface Transcript {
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
  if (chat.leaf === null || limit === 0) return { messages: [], truncated: false }
  const query = db.prepare(`${ancestors(historyPageSize)}
    SELECT m.parent_id,m.excluded,m.role,CASE WHEN m.excluded=0 THEN m.content END AS content,
      m.created_at,m.speaker_id,m.speaker_name,${imageColumn} ${full ? ',s.transcript' : ''}
    FROM path CROSS JOIN messages m ON m.id=path.id
    ${full ? 'LEFT JOIN reply_steps s ON s.message_id=m.id AND m.excluded=0' : ''}
    WHERE m.chat_id=$chat LIMIT $size`)
  const messages: Message[] = []
  let visibleCount = 0
  const recent: Message[] = []
  let cursor: number | null = chat.leaf
  let remaining = window?.available ?? Infinity
  const count = limit === null || limit < 0 ? Infinity : limit
  const scanDepth = window?.scanDepth ?? 0
  let truncated = false
  while (cursor !== null) {
    const leaf: number = cursor
    cursor = null
    // Materialize only the unfinished part of the two windows before a counter can suspend.
    const needed = Math.max(truncated ? 0 : count - visibleCount, scanDepth - recent.length)
    const size = Math.min(historyPageSize, needed)
    for (const row of query.all({ chat: chat.id, world: chat.worldId, leaf, size })) {
      cursor = row.parent_id === null ? null : Number(row.parent_id)
      if (row.excluded) continue
      const name = typeof row.speaker_name === 'string' ? row.speaker_name : undefined
      const speakerId = typeof row.speaker_id === 'string' ? row.speaker_id : undefined
      const content = String(row.content)
      const timestamp = Number(row.created_at)
      const visible = withSpeaker(
        row.role === 'user'
          ? { role: 'user', content, timestamp, ...attachments(row.image_ids) }
          : localReply(content, timestamp),
        name,
        speakerId,
      )
      if (recent.length < scanDepth) recent.push(visible)
      if (!truncated) {
        if (full && row.role === 'assistant') {
          const steps = readSteps(row.transcript)
          // Restore tool transcripts atomically when the descending path is reversed.
          for (let i = steps.length - 1; i >= 0; i--) messages.push(withSpeaker(steps[i]!, name, speakerId))
        } else messages.push(visible)
        visibleCount++
        // Only visible text goes to the meter, never tool arguments, reasoning or image bytes.
        if (window && count === Infinity) remaining -= yield* countMessage(visible, window.meter)
        // Keep the final user/reply boundary for a single large answer even in a tiny window.
        if (visibleCount >= count || (remaining <= 0 && (visibleCount > 1 || visible.role === 'user')))
          truncated = cursor !== null
      }
      if (truncated && recent.length >= scanDepth) break
      if (window) yield
    }
    if (truncated && recent.length >= scanDepth) break
    if (cursor !== null) yield
  }
  return {
    messages: messages.reverse(),
    scan: recent.length > visibleCount ? recent.reverse() : undefined,
    truncated,
  }
}

export { finish } from '../prompt/work.ts'
