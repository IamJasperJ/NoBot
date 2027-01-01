import { randomUUID } from 'node:crypto'
import {
  type BrowserContext,
  type GenerationContext,
  historyWindow,
  type Operation,
  projectsDialogue,
} from '../../shared/generation.ts'
import {
  cardScriptPermissions,
  type DataPermission,
  type PluginPanel,
  promptPermissions,
  type snapshotKeys,
} from '../../shared/plugins.ts'
import type { ChatCursor, ChatStore } from '../chats/store.ts'
import { currentView } from '../chats/views.ts'
import { Conflict, DomainError } from '../i18n/index.ts'
import { pluginData } from './data.ts'
import type { PluginHost } from './host.ts'
import { encodeHistory, type HistoryReceipt } from './panel-history.ts'
import { PromptChannel } from './prompt-channel.ts'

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
  lifetime: AbortController
  view?: AbortSignal
}
const ttl = 30 * 60 * 1000
function denied(): never {
  throw new DomainError('PLUGIN_ACCESS_DENIED')
}

// Only a direct preset panel can obtain a grant bound to a preset.
function canPrompt(panel: PluginPanel, grant: Grant) {
  return (
    !!grant.preset &&
    panel.start === 'preset' &&
    panel.filters?.includes('prompt') &&
    promptPermissions.every((k) => grant.permissions.has(k))
  )
}

// A panel is tied to one selected chat and one installed instance, even if its ID is reused.
export class PanelSessions {
  private readonly grants = new Map<string, Grant>()
  private readonly channels = new Map<string, PromptChannel>()
  private readonly host: PluginHost
  private readonly store: ChatStore
  private readonly assertIdle: (chat: ChatCursor) => void
  private readonly unsubscribe: () => void
  constructor(host: PluginHost, store: ChatStore, assertIdle: (chat: ChatCursor) => void) {
    this.host = host
    this.store = store
    this.assertIdle = assertIdle
    const selection = store.hooks.on('chat.selected', ({ worldId, chatId }) => {
      for (const [key, g] of this.grants) if (!g.view && (g.world !== worldId || g.chat !== chatId)) this.drop(key)
    })
    const changed = store.hooks.on('chat.changed', ({ worldId, chatId, change }) => {
      if (!this.grants.size || (change !== 'configured' && change !== 'participants')) return
      const active = store.prompts.scriptBinding(store.cursor(chatId, worldId))?.id
      for (const [key, g] of this.grants)
        if (g.preset && g.world === worldId && g.chat === chatId && g.preset !== active) this.drop(key)
    })
    this.unsubscribe = () => {
      selection()
      changed()
    }
  }
  close() {
    this.unsubscribe()
    for (const channel of this.channels.values()) channel.close()
    for (const token of this.grants.keys()) this.drop(token)
  }
  private selected(chat: ChatCursor) {
    const tab = currentView()
    if (tab) {
      if (tab.lifetime.signal.aborted || tab.target?.worldId !== chat.worldId || tab.target.chatId !== chat.id) denied()
      return
    }
    if (this.store.worlds.selectedId() !== chat.worldId || this.store.selectedChatId(chat.worldId) !== chat.id) denied()
  }
  open(chat: ChatCursor, id: string, version: number, permissions: DataPermission[], preset?: string) {
    this.selected(chat)
    const { panel, signal, direct } = this.host.surface(id, version)
    if (panel.filters?.includes('prompt') && !direct) denied()
    if (direct && panel.start === 'preset') {
      const binding = this.store.prompts.scriptBinding(chat)
      if (!preset || !binding || preset !== binding.id) denied()
      if (binding.restricted && permissions.some((op) => !cardScriptPermissions.includes(op))) denied()
    } else if (preset !== undefined) denied()
    const now = Date.now()
    for (const [key, g] of this.grants) if (g.signal.aborted || g.expires <= now) this.drop(key)
    if (!permissions.length || permissions.some((op) => !panel.permissions?.includes(op)) || this.grants.size >= 128)
      denied()
    const token = randomUUID()
    const view = currentView()?.lifetime.signal
    const lifetime = new AbortController()
    view?.addEventListener('abort', () => this.drop(token), { once: true, signal: lifetime.signal })
    this.grants.set(token, {
      view,
      id,
      version,
      world: chat.worldId,
      chat: chat.id,
      signal,
      preset,
      permissions: new Set(permissions),
      lifetime,
      expires: now + ttl,
    })
    return { token }
  }
  revoke(token: string, world: number, chat: number, id: string) {
    const g = this.grants.get(token)
    if (g && (g.view !== currentView()?.lifetime.signal || g.id !== id || g.world !== world || g.chat !== chat))
      denied()
    this.drop(token)
  }
  private drop(token: string) {
    for (const channel of this.channels.values()) if (channel.token === token) channel.close()
    this.grants.get(token)?.lifetime.abort()
    this.grants.delete(token)
  }
  private authorize(chat: ChatCursor, token: string, permission: DataPermission, id?: string) {
    const g = this.grants.get(token)
    if (
      !g ||
      g.view !== currentView()?.lifetime.signal ||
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
    const binding = g.preset ? this.store.prompts.scriptBinding(chat) : undefined
    if (signal !== g.signal || g.preset !== binding?.id) {
      this.drop(token)
      denied()
    }
    g.expires = Date.now() + ttl
    return { panel, grant: g, binding }
  }
  private assertWritable(chat: ChatCursor, token: string) {
    // A preview has no job lock. Its callbacks must still reject writes and nested generation.
    for (const channel of this.channels.values()) if (channel.token === token && channel.preparing) denied()
    this.assertIdle(chat)
  }

  draftSignal(chat: ChatCursor, id: string, token: string, context: boolean) {
    const { grant, panel } = this.authorize(chat, token, 'generation.draft', id)
    if (context && (panel.contextAutomation || !grant.permissions.has('messages.read'))) denied()
    this.assertWritable(chat, token)
    return AbortSignal.any([grant.signal, grant.lifetime.signal])
  }

  snapshot(
    chat: ChatCursor,
    id: string,
    token: string,
    revision: number,
    keys: readonly (typeof snapshotKeys)[number][],
  ) {
    if (!keys.length) denied()
    const { grant } = this.authorize(chat, token, `${keys[0]!}.read`, id)
    if (keys.some((key) => !grant.permissions.has(`${key}.read`))) denied()
    if (chat.revision !== revision) throw new Conflict('CHAT_REVISION_CONFLICT')
    const values = keys.map((key) =>
      pluginData(
        this.store,
        chat,
        id,
        grant.signal,
        `${key}.read`,
        key === 'variables' || key === 'storage' ? { sdk: true } : {},
        grant.preset,
        grant.permissions,
      ),
    )
    return { revision, values }
  }
  execute(
    chat: ChatCursor,
    id: string,
    call: { token: string; op: DataPermission; args: unknown; revision: number; history?: string | null },
  ) {
    const { grant, panel } = this.authorize(chat, call.token, call.op, id)
    if (
      call.op === 'messages.read' &&
      call.args &&
      typeof call.args === 'object' &&
      'outline' in call.args &&
      call.args.outline &&
      !panel.filters?.includes('history') &&
      !canPrompt(panel, grant)
    )
      denied()
    if (call.revision !== chat.revision) throw new Conflict('CHAT_REVISION_CONFLICT')
    if (call.op === 'generation.draft') denied()
    if (call.op.endsWith('.write')) this.assertWritable(chat, call.token)
    const result = pluginData(this.store, chat, id, grant.signal, call.op, call.args, grant.preset, grant.permissions)
    if (
      call.op === 'messages.read' &&
      call.history !== undefined &&
      result &&
      typeof result === 'object' &&
      'messages' in result &&
      Array.isArray(result.messages)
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
  openPrompt(chat: ChatCursor, id: string, token: string) {
    const { panel, grant, binding } = this.authorize(chat, token, 'messages.read', id)
    if (!binding || !canPrompt(panel, grant)) denied()
    if (this.channels.size >= 8) throw new Conflict('PLUGIN_PROMPT_BUSY')
    const check = (revision: number) => {
      const current = this.store.cursor(chat.id, chat.worldId)
      if (current.revision !== revision) throw new Conflict('CHAT_REVISION_CONFLICT')
      if (this.authorize(current, token, 'messages.read', id).binding?.revision !== binding.revision) denied()
    }
    const channel = new PromptChannel(token, chat.revision, grant.signal, check, () => this.channels.delete(channel.id))
    this.channels.set(channel.id, channel)
    return { id: channel.id }
  }
  pollPrompt(
    chat: ChatCursor,
    id: string,
    ticket: string,
    token: string,
    revision: number,
    reply: unknown,
    signal: AbortSignal,
  ) {
    const channel = this.channels.get(ticket)
    if (!channel || channel.token !== token) denied()
    try {
      this.authorize(chat, token, 'messages.read', id)
      if (revision !== channel.origin) throw new Conflict('CHAT_REVISION_CONFLICT')
    } catch (error) {
      channel.close()
      throw error
    }
    return channel.poll(reply, signal)
  }
  finish(context?: GenerationContext) {
    if (!context?.promptFilter) return
    for (const channel of this.channels.values()) if (channel.filter === context.promptFilter) channel.close()
  }
  // Strip the bearer tokens at the HTTP boundary. The generation pipeline sees only a checked text projection.
  context(chat: ChatCursor, operation: Operation, browser?: BrowserContext): GenerationContext | undefined {
    if (!browser) return
    const context: GenerationContext = { isMobile: browser.isMobile, firstDisplayed: browser.firstDisplayed }
    if (browser.injections?.length) {
      if (!projectsDialogue(operation)) denied()
      const owners = new Set<string>()
      context.injections = browser.injections.flatMap(({ token, prompts }) => {
        const { grant, panel } = this.authorize(chat, token, 'prompt.inject')
        if (owners.has(grant.id) || !panel.filters?.includes('injections')) denied()
        owners.add(grant.id)
        return prompts.map((p) => ({ ...p, id: `injection/${grant.id}/${p.id}` }))
      })
    }
    if (!browser.projection) return context
    const { tokens, dialogue, history, retain, omitEarlier, channel: ticket } = browser.projection
    const channel = ticket && this.channels.get(ticket)
    if (ticket && (!channel || !tokens.includes(channel.token))) denied()
    const filters = tokens.map((token) =>
      channel && token === channel.token
        ? (this.authorize(chat, token, 'messages.read').panel.filters ?? [])
        : this.checkDialogue(chat, token),
    )
    const edits = new Map<number, string | null>()
    if (dialogue) {
      if (!filters.some((f) => f.includes('dialogue'))) denied()
      if (operation.type !== 'ask' || !operation.text.trim() || !dialogue.text.trim()) denied()
      if (dialogue.text !== operation.text) context.input = dialogue.text
    }
    if (dialogue?.previous) {
      if (chat.leaf !== dialogue.previous.id || !dialogue.previous.text.trim()) denied()
      const row = this.store.timeline.actionMessage(chat, dialogue.previous.id)
      if (row.role !== 'assistant' || row.kind === 'narrator') denied()
      edits.set(row.id, dialogue.previous.text)
    }
    if (channel || history || retain || omitEarlier) {
      if (
        ((history || retain || omitEarlier) && !filters.some((f) => f.includes('history'))) ||
        ((history || retain || omitEarlier) && operation.type === 'auto' && operation.count > 1) ||
        !projectsDialogue(operation)
      )
        denied()
      const target = operation.type === 'retry' ? operation.id : undefined
      const { messages, start } = this.store.timeline.pluginHistory(chat, historyWindow, target)
      if (start) context.windowStart = messages[0]?.id
      if (channel) {
        const { grant, binding } = this.authorize(chat, channel.token, 'messages.read')
        if (!binding) denied()
        context.promptVariables = grant.permissions.has('variables.read')
        context.promptState = {
          plugin: grant.id,
          revision: binding.revision,
          ...(binding.composite ? { binding: binding.id } : { preset: binding.id }),
        }
        if (operation.type === 'retry' || operation.type === 'continue') {
          const state = context.promptState
          const view = this.store.restoreDialogue(messages, state)
          if (view) {
            context.promptState.dialogue = view.dialogue
            edits.set(view.user, view.dialogue.user)
            edits.set(view.assistant, view.dialogue.assistant)
          }
        }
      }
      if (omitEarlier) {
        if (!context.windowStart || omitEarlier.length !== start) denied()
        let index = 0
        for (const row of this.store.timeline.earlierRows(chat, context.windowStart, omitEarlier.length))
          if (omitEarlier[index++] === '1' && row.role !== 'h') edits.set(row.id, null)
      }
      if (retain) {
        if (retain.assistant === 0 && (operation.type === 'continue' || dialogue?.previous)) denied()
        context.retain = retain
      }
      const allowed = new Set(messages.map((m) => m.id))
      if (target) allowed.delete(target)
      for (const { id, text } of history ?? []) {
        if (!allowed.has(id) || edits.has(id) || (operation.type === 'continue' && id === chat.leaf && text === null))
          denied()
        edits.set(id, text)
      }
    }
    if (edits.size) context.history = edits
    if (channel) {
      const steps = operation.type === 'auto' ? operation.count : 1
      context.promptFilter = channel.claim(steps)
      if (steps > 1)
        context.afterCommit = (revision) => {
          channel.afterCommit(revision)
          const current = this.store.cursor(chat.id, chat.worldId)
          const { messages, start } = this.store.timeline.pluginHistory(current, historyWindow)
          context.windowStart = start ? messages[0]?.id : undefined
        }
    }
    return context
  }
}
