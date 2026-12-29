import { randomUUID } from 'node:crypto'
import { type BrowserContext, type GenerationContext, historyWindow, type Operation } from '../../shared/generation.ts'
import type { DataPermission } from '../../shared/plugins.ts'
import type { ChatCursor, ChatStore } from '../chats/store.ts'
import { Conflict, DomainError } from '../i18n/index.ts'
import { pluginData } from './data.ts'
import type { PluginHost } from './host.ts'
import { encodeHistory, type HistoryReceipt } from './panel-history.ts'

type Grant = {
  id: string
  version: number
  world: number
  chat: number
  signal: AbortSignal
  preset?: string
  permissions: ReadonlySet<DataPermission>
  history?: HistoryReceipt
  expires: number
}
const ttl = 30 * 60 * 1000
function denied(): never {
  throw new DomainError('PLUGIN_ACCESS_DENIED')
}

// A panel is tied to one selected chat and one installed instance, even if its ID is reused.
export class PanelSessions {
  private readonly grants = new Map<string, Grant>()
  private readonly host: PluginHost
  private readonly store: ChatStore
  private readonly assertIdle: (chat: ChatCursor) => void
  private readonly unsubscribe: () => void
  constructor(host: PluginHost, store: ChatStore, assertIdle: (chat: ChatCursor) => void) {
    this.host = host
    this.store = store
    this.assertIdle = assertIdle
    this.unsubscribe = store.hooks.on('chat.selected', ({ worldId, chatId }) => {
      for (const [key, g] of this.grants) if (g.world !== worldId || g.chat !== chatId) this.grants.delete(key)
    })
  }
  close() {
    this.unsubscribe()
    this.grants.clear()
  }
  private selected(chat: ChatCursor) {
    if (this.store.worlds.selectedId() !== chat.worldId || this.store.selectedChatId(chat.worldId) !== chat.id) denied()
  }
  private activePreset(chat: ChatCursor) {
    return this.store.prompts.scriptBinding(chat)?.id
  }
  open(chat: ChatCursor, id: string, version: number, permissions: DataPermission[], preset?: string) {
    this.selected(chat)
    const { panel, signal, direct } = this.host.surface(id, version)
    if (direct && panel.start === 'preset') {
      if (!preset || preset !== this.activePreset(chat)) denied()
    } else if (preset !== undefined) denied()
    const now = Date.now()
    for (const [key, g] of this.grants) if (g.signal.aborted || g.expires <= now) this.grants.delete(key)
    if (!permissions.length || permissions.some((op) => !panel.permissions?.includes(op)) || this.grants.size >= 128)
      denied()
    const token = randomUUID()
    this.grants.set(token, {
      id,
      version,
      world: chat.worldId,
      chat: chat.id,
      signal,
      preset,
      permissions: new Set(permissions),
      expires: now + ttl,
    })
    return { token }
  }
  revoke(token: string, world: number, chat: number, id: string) {
    const g = this.grants.get(token)
    if (g && (g.id !== id || g.world !== world || g.chat !== chat)) denied()
    this.grants.delete(token)
  }
  private authorize(chat: ChatCursor, token: string, permission: DataPermission, id?: string) {
    const g = this.grants.get(token)
    if (
      !g ||
      g.signal.aborted ||
      g.expires <= Date.now() ||
      !g.permissions.has(permission) ||
      g.world !== chat.worldId ||
      g.chat !== chat.id ||
      (id !== undefined && id !== g.id)
    )
      denied()
    this.selected(chat)
    const { panel, signal } = this.host.surface(g.id, g.version)
    if (signal !== g.signal || (g.preset && g.preset !== this.activePreset(chat))) denied()
    g.expires = Date.now() + ttl
    return { panel, grant: g }
  }
  execute(
    chat: ChatCursor,
    id: string,
    call: { token: string; op: DataPermission; args: unknown; revision: number; history?: string | null },
  ) {
    const { grant } = this.authorize(chat, call.token, call.op, id)
    if (call.revision !== chat.revision) throw new Conflict('CHAT_REVISION_CONFLICT')
    if (call.op.endsWith('.write')) this.assertIdle(chat)
    const result = pluginData(this.store, chat, id, grant.signal, call.op, call.args, grant.preset)
    if (
      call.op === 'messages.read' &&
      call.history !== undefined &&
      result &&
      typeof result === 'object' &&
      'messages' in result
    ) {
      const previous = grant.history?.id === call.history ? grant.history : undefined
      const { next, messages } = encodeHistory(result.messages, previous)
      grant.history = next
      return { revision: chat.revision, history: next.id, result: { ...result, messages } }
    }
    return { result, revision: this.store.cursor(chat.id, chat.worldId).revision }
  }
  checkDialogue(chat: ChatCursor, token: string, id?: string) {
    const { panel } = this.authorize(chat, token, 'messages.read', id)
    if (!panel.filters?.includes('dialogue')) denied()
    return panel.filters
  }
  // Strip the bearer tokens at the HTTP boundary. The generation pipeline sees only a checked text projection.
  context(chat: ChatCursor, operation: Operation, browser?: BrowserContext): GenerationContext | undefined {
    if (!browser?.projection) return browser && { isMobile: browser.isMobile, firstDisplayed: browser.firstDisplayed }
    const { tokens, dialogue, history } = browser.projection
    const filters = tokens.map((token) => this.checkDialogue(chat, token))
    const context: GenerationContext = { isMobile: browser.isMobile, firstDisplayed: browser.firstDisplayed }
    const edits = new Map<number, string | null>()
    if (dialogue) {
      if (operation.type !== 'ask' || !operation.text.trim() || !dialogue.text.trim()) denied()
      if (dialogue.text !== operation.text) context.input = dialogue.text
    }
    if (dialogue?.previous) {
      if (chat.leaf !== dialogue.previous.id || !dialogue.previous.text.trim()) denied()
      const row = this.store.timeline.actionMessage(chat, dialogue.previous.id)
      if (row.role !== 'assistant' || row.kind === 'narrator') denied()
      edits.set(row.id, dialogue.previous.text)
    }
    if (history?.length) {
      if (
        !filters.some((f) => f.includes('history')) ||
        !['ask', 'follow', 'continue', 'retry'].includes(operation.type)
      )
        denied()
      const target = operation.type === 'retry' ? operation.id : undefined
      const { messages } = this.store.timeline.pluginHistory(chat, historyWindow, target)
      const allowed = new Set(messages.map((m) => m.id))
      if (target) allowed.delete(target)
      for (const { id, text } of history) {
        if (!allowed.has(id) || edits.has(id) || (operation.type === 'continue' && id === chat.leaf && text === null))
          denied()
        edits.set(id, text)
      }
    }
    if (edits.size) context.history = edits
    return context
  }
}
