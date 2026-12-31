import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { DomainError } from '../i18n/index.ts'
import type { ChatCursor, ChatStore } from './store.ts'

type Location = { worldId: number; chatId: number | null }
const active = new AsyncLocalStorage<ChatView>()
export const currentView = () => active.getStore()

// The request context follows asynchronous imports, forks and prompt channels.
// A new selection ends the previous panel grants, even when the tab later returns.
class ChatView {
  target?: Location
  lifetime = new AbortController()

  select(target: Location) {
    if (this.target?.worldId === target.worldId && this.target.chatId === target.chatId) return
    this.lifetime.abort()
    this.lifetime = new AbortController()
    this.target = target
  }
}

export class ChatViews {
  private readonly tabs = new Map<string, ChatView>()
  private readonly detach: (() => void)[]

  private readonly instance = randomUUID()
  private resources = 0

  // The workspace owns this clock. Reopening it invalidates tokens held by older pages.
  version(chat: ChatCursor, presentation: string) {
    const key = `${this.instance}.${chat.worldId}.${chat.id}.${this.resources}.${presentation}`
    return (revision: number) => `${key}.${revision}`
  }

  constructor(store: ChatStore) {
    const changed = () => {
      this.resources++
    }
    this.detach = [
      ...(
        [
          'character.changed',
          'preset.changed',
          'preset.bound',
          'cast.changed',
          'persona.changed',
          'atlas.changed',
          'preferences.changed',
          'lore.changed',
          'lorebook.changed',
        ] as const
      ).map((name) => store.hooks.on(name, changed)),
      store.hooks.on('chat.selected', ({ worldId, chatId }) => {
        // A deletion can clear the account default while this tab is reading another chat.
        if (chatId !== null) currentView()?.select({ worldId, chatId })
      }),
      store.hooks.on('chat.changed', ({ worldId, chatId, change }) => {
        if (change !== 'deleted') return
        for (const tab of this.tabs.values())
          if (tab.target?.worldId === worldId && tab.target.chatId === chatId) tab.select({ worldId, chatId: null })
      }),
      store.hooks.on('world.changed', ({ worldId, change }) => {
        changed()
        if (change !== 'deleted') return
        for (const tab of this.tabs.values())
          if (tab.target?.worldId === worldId) tab.select({ worldId: 1, chatId: store.selectedChatId(1) })
      }),
    ]
  }

  run(id: string, next: () => Promise<void>) {
    const tab = this.tabs.get(id) ?? new ChatView()
    this.tabs.delete(id)
    if (this.tabs.size >= 128) {
      const oldest = this.tabs.keys().next().value!
      this.tabs.get(oldest)!.lifetime.abort()
      this.tabs.delete(oldest)
    }
    this.tabs.set(id, tab)
    return active.run(tab, next)
  }

  close() {
    for (const detach of this.detach) detach()
    for (const view of this.tabs.values()) view.lifetime.abort()
    this.tabs.clear()
  }
}

// A previously loaded page can outlive the server workspace. Re-resolve its IDs
// inside this account before allowing grants. Missing chats return to the world.
export function resumeTarget(store: ChatStore, prior?: Location): { worldId: number; cursor: ChatCursor | null } {
  const tab = currentView()
  const saved = tab && (tab.target ?? prior)
  let worldId = saved?.worldId ?? store.worlds.selectedId()
  const id = saved ? saved.chatId : store.selectedChatId(worldId)
  let cursor: ChatCursor | null = null
  try {
    if (id !== null) cursor = store.cursor(id, worldId)
    else store.worlds.get(worldId)
  } catch (err) {
    if (!(err instanceof DomainError) || (err.code !== 'CHAT_NOT_FOUND' && err.code !== 'WORLD_NOT_FOUND')) throw err
    if (!store.worlds.list().some((w) => w.id === worldId)) worldId = 1
  }
  tab?.select({ worldId, chatId: cursor?.id ?? null })
  return { worldId, cursor }
}
