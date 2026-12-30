import { z } from 'zod'
import { type Fields, type SavedPrompt, savedPrompt } from '../chats/metadata.ts'
import type { ChatCursor, ChatStore } from '../chats/store.ts'

// JSONL can carry executable filters. They are archival only, never evaluated or silently dropped.
const positions = ['after', 'in_chat', 'before'] as const
const roles = ['system', 'user', 'assistant'] as const
const external = z.strictObject({
  value: z.string(),
  position: z.number().int().min(-1).max(2).default(0),
  depth: z.number().default(4),
  role: z.number().int().min(0).max(2).default(0),
  scan: z.boolean().default(false),
  filter: z.null().optional(),
  ephemeral: z.boolean().default(false),
})
export function exportedPrompts(items: SavedPrompt[]) {
  return Object.fromEntries(
    items.map(({ id, role, content, position, depth, should_scan, once }) => [
      id,
      {
        value: content,
        depth,
        role: roles.indexOf(role),
        position: position === 'none' ? -1 : positions.indexOf(position),
        scan: should_scan,
        filter: null,
        ...(once && { ephemeral: true }),
      },
    ]),
  )
}
export function pendingPrompts(fields: Fields) {
  return Object.entries(fields).map(([id, raw]) => {
    const parsed = external.safeParse(raw)
    if (parsed.success) {
      const { value, depth, role, position, scan, ephemeral } = parsed.data
      const item = savedPrompt.safeParse({
        id,
        content: value,
        position: position < 0 ? 'none' : positions[position],
        depth,
        role: roles[role],
        should_scan: scan,
        once: ephemeral,
      })
      if (item.success) return { id, item: item.data }
    }
    return { id }
  })
}
export function promptList(store: ChatStore, chat: ChatCursor) {
  return {
    revision: chat.revision,
    active: store.metadata.prompts(chat),
    pending: pendingPrompts(store.metadata.injections(chat)),
  }
}
export type PromptList = ReturnType<typeof promptList>
