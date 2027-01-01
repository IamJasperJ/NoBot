import { observeLifecycle } from './lifecycle.js'
import { substitute } from './macros.js'
// 隐藏楼层只表示位置，不能把原始 ID、姓名、消息变量或正文交给页面。
export const hiddenFloor = Object.freeze({ is_system: true, system: true, is_user: false, name: '', mes: '' })
export function windowStart(history) {
  return history.start ?? history.total - history.messages.length
}
export function loadRows(rows, history) {
  rows.length = 0
  rows.length = history.total
  rows.fill(hiddenFloor, windowStart(history))
  for (const m of history.messages) {
    rows[m.index] = {
      id: m.id,
      timestamp: m.timestamp,
      name: m.name,
      mes: m.text,
      extra: structuredClone(m.extra ?? {}),
      ...(m.swipeExtras && { swipeExtras: structuredClone(m.swipeExtras) }),
      system: m.system,
      swipes: m.swipes?.slice(),
      swipe_id: m.swipe,
      is_user: m.role === 'user',
      is_system: false,
    }
  }
}
export function chatContext(ctx, host, events, getVariables) {
  const { tavern_events: types, eventEmit: emit } = events
  const lifecycle = observeLifecycle(ctx, host, events)
  const eventSource = Object.freeze({
    on: (type, fn) => events.eventOn(type, fn).stop,
    makeFirst: events.eventMakeFirst,
    makeLast: events.eventMakeLast,
    removeListener: events.eventRemoveListener,
    emit,
  })
  const chat = []
  let baseline = new Map()
  let current
  let preset
  const rendered = new Map()
  function notifyRendered() {
    if (!current) return
    const indices = new Map(current.messages.map((m) => [m.id, m.index]))
    for (const [id, role] of rendered) {
      const index = indices.get(id)
      if (index === undefined) continue
      rendered.delete(id)
      const event = role === 'user' ? types.USER_MESSAGE_RENDERED : types.CHARACTER_MESSAGE_RENDERED
      lifecycle.enqueue(() => emit(event, index))
    }
  }
  host.on('message.rendered', ({ id, role }) => {
    if (rendered.size >= 128) rendered.delete(rendered.keys().next().value)
    rendered.set(id, role)
    queueMicrotask(notifyRendered)
  })
  ctx.observe((changed) => {
    if (changed.includes('preset')) {
      const next = ctx.read('preset')
      if (preset && (preset.id !== next.id || preset.revision !== next.revision || preset.name !== next.name)) {
        lifecycle.enqueue(async () => {
          await emit(types.OAI_PRESET_CHANGED_AFTER)
          await emit(types.PRESET_CHANGED, { apiId: 'openai', name: next.name })
        })
      }
      preset = next
    }
    if (!changed.includes('messages')) return
    const prior = current,
      before = baseline
    current = ctx.read('messages')
    baseline = new Map()
    loadRows(chat, current)
    const changes = []
    const navigation =
      prior && current.navigation?.revision !== prior.navigation?.revision ? current.navigation : undefined
    if (navigation) changes.push(['nobot.navigation', navigation])
    const persona = (h) => h.members.find((m) => m.role === 'user')
    const nextPlayer = persona(current),
      priorPlayer = prior && persona(prior)
    if (prior && (priorPlayer?.name !== nextPlayer?.name || priorPlayer?.id !== nextPlayer?.id)) {
      changes.push([types.PERSONA_CHANGED, nextPlayer?.id ?? nextPlayer?.name ?? null])
    }
    if (prior && windowStart(current) < windowStart(prior) && current.total === prior.total)
      changes.push([types.MORE_MESSAGES_LOADED])
    const priorIds = new Set([...before.values()].map((row) => row.id))
    for (const m of current.messages) {
      const old = before.get(m.index)
      baseline.set(m.index, { ...m, entry: chat[m.index] })
      if (!prior || (navigation && navigation.kind !== 'alternative' && navigation.kind !== 'regenerated')) continue
      if (m.index >= prior.total) {
        // An automatic panel receives the submitted player message during prompt preparation.
        if (m.role !== 'user') changes.push([types.MESSAGE_RECEIVED, m.index, lifecycle.type ?? 'normal'])
        else if (!lifecycle.sent) changes.push([types.MESSAGE_SENT, m.index])
      } else if (old && old.id !== m.id) {
        if (!priorIds.has(m.id) && old.swipe !== undefined && m.swipe !== undefined)
          changes.push([types.MESSAGE_SWIPED, m.index])
      } else if (!old && prior.total === current.total && m.index >= windowStart(prior)) {
        changes.push([types.MESSAGE_UPDATED, m.index])
      } else if (old && old.text !== m.text)
        changes.push([types.MESSAGE_EDITED, m.index], [types.MESSAGE_UPDATED, m.index])
    }
    if (prior && !navigation && prior.total === current.total) {
      for (const index of before.keys()) {
        if (index >= windowStart(current) && !baseline.has(index)) changes.push([types.MESSAGE_UPDATED, index])
      }
    }
    if (!prior && !ctx.automatic) changes.push([types.CHAT_CHANGED, String(current.chatId)])
    else if (prior && !navigation && prior.total > current.total) changes.push([types.MESSAGE_DELETED, current.total])
    async function notify() {
      for (const change of changes) await emit(...change)
      notifyRendered()
    }
    lifecycle.enqueue(notify)
  })
  function edits() {
    if (!current || chat.length !== current.total) throw Error('Only in-place text edits are supported')
    const updates = []
    for (const [index, m] of baseline) {
      if (chat[index] !== m.entry || typeof m.entry.mes !== 'string') throw Error('Message identity changed')
      const text = m.entry.mes !== m.text
      const extra = JSON.stringify(m.entry.extra) !== JSON.stringify(m.extra ?? {})
      if (text || extra)
        updates.push({
          id: m.id,
          ...(text && { text: m.entry.mes }),
          ...(extra && { extra: structuredClone(m.entry.extra) }),
        })
    }
    return updates
  }

  async function saveChat() {
    const updates = edits()
    if (updates.length) await ctx.write('messages', updates)
  }
  function getContext() {
    if (!current) throw Error('Call NoBot.loadChat() before reading the chat')
    const characters = current.members.filter((m) => m.role === 'assistant')
    const env = ctx.macroContext
    return {
      chat: ctx.draft() ?? chat,
      chatId: String(current.chatId),
      getCurrentChatId: () => String(current.chatId),
      name1: env?.names.user ?? current.members.find((m) => m.role === 'user')?.name ?? 'User',
      name2: env?.names.char ?? characters[0]?.name ?? 'NoBot',
      characters,
      characterId: env ? env.actor : characters.length === 1 ? 0 : undefined,
      eventSource,
      eventTypes: types,
      saveChat,
      hasChanges: () => edits().length > 0,
      ...(ctx.can('preset.read') && { chatCompletionSettings: { preset_settings_openai: ctx.read('preset').name } }),
    }
  }
  return {
    getContext,
    async loadChat({ refresh = false } = {}) {
      if (refresh) await ctx.refreshChat()
      else await ctx.flush()
      return getContext()
    },

    substitudeMacros(text) {
      return substitute(String(text), ctx, getContext(), getVariables)
    },
  }
}
