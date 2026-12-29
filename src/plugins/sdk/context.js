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
      name: m.name,
      mes: m.text,
      system: m.system,
      swipes: m.swipes?.slice(),
      swipe_id: m.swipe,
      is_user: m.role === 'user',
      is_system: false,
    }
  }
}
export function chatContext(ctx, host, events) {
  const { tavern_events: types, eventEmit: emit } = events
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
  const rendered = new Map()
  function notifyRendered() {
    if (!current) return
    const indices = new Map(current.messages.map((m) => [m.id, m.index]))
    for (const [id, role] of rendered) {
      const index = indices.get(id)
      if (index === undefined) continue
      rendered.delete(id)
      void emit(role === 'user' ? types.USER_MESSAGE_RENDERED : types.CHARACTER_MESSAGE_RENDERED, index)
    }
  }
  host.on('message.rendered', ({ id, role }) => {
    if (rendered.size >= 128) rendered.delete(rendered.keys().next().value)
    rendered.set(id, role)
    queueMicrotask(notifyRendered)
  })
  ctx.observe((changed) => {
    if (!changed.includes('messages')) return
    const prior = current,
      before = baseline
    current = ctx.read('messages')
    baseline = new Map()
    loadRows(chat, current)
    const changes = []
    const priorIds = new Set([...before.values()].map((row) => row.id))
    for (const m of current.messages) {
      const old = before.get(m.index)
      baseline.set(m.index, { ...m, entry: chat[m.index] })
      if (!prior) continue
      if (m.index >= prior.total) {
        // 预设在生成准备阶段已收到玩家事件，持久化回读无需再次触发。
        if (m.role !== 'user' || !ctx.automatic)
          changes.push([m.role === 'user' ? types.MESSAGE_SENT : types.MESSAGE_RECEIVED, m.index])
      } else if (old && old.id !== m.id) {
        if (!priorIds.has(m.id) && old.swipe !== undefined && m.swipe !== undefined)
          changes.push([types.MESSAGE_SWIPED, m.index])
      } else if (!old && prior.total === current.total && m.index >= windowStart(prior)) {
        changes.push([types.MESSAGE_UPDATED, m.index])
      } else if (old && old.text !== m.text)
        changes.push([types.MESSAGE_EDITED, m.index], [types.MESSAGE_UPDATED, m.index])
    }
    if (prior && prior.total === current.total) {
      for (const index of before.keys()) {
        if (index >= windowStart(current) && !baseline.has(index)) changes.push([types.MESSAGE_UPDATED, index])
      }
    }
    if (!prior) changes.push([types.CHAT_CHANGED, String(current.chatId)])
    else if (prior.total > current.total) changes.push([types.MESSAGE_DELETED, current.total])
    async function notify() {
      for (const change of changes) await emit(...change)
      notifyRendered()
    }
    void notify().catch(ctx.failed)
  })
  function edits() {
    if (!current || chat.length !== current.total) throw Error('Only in-place text edits are supported')
    const updates = []
    for (const [index, m] of baseline) {
      if (chat[index] !== m.entry || typeof m.entry.mes !== 'string') throw Error('Message identity changed')
      if (m.entry.mes !== m.text) updates.push({ id: m.id, text: m.entry.mes })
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
    return {
      chat: ctx.draft() ?? chat,
      chatId: String(current.chatId),
      getCurrentChatId: () => String(current.chatId),
      name1: current.members.find((m) => m.role === 'user')?.name ?? 'User',
      name2: characters[0]?.name ?? 'NoBot',
      characters,
      characterId: characters.length === 1 ? 0 : undefined,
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
      const { name1, name2, chat } = getContext()
      return String(text).replace(
        /\{\{\s*(user|char|lastUserMessage|lastCharMessage|lastMessage|lastMessageId|allChatRange)\s*\}\}/gi,
        (_, name) => {
          switch (name.toLowerCase()) {
            case 'user':
              return name1
            case 'char':
              return name2
            case 'lastmessageid':
              return String(chat.length - 1)
            case 'allchatrange':
              return chat.length ? `0-${chat.length - 1}` : ''
            case 'lastmessage':
              return chat.findLast((m) => m && !m.is_system && !m.reference)?.mes ?? ''
            default:
              return (
                chat.findLast(
                  (m) => m && !m.is_system && !m.reference && m.is_user === (name.toLowerCase() === 'lastusermessage'),
                )?.mes ?? ''
              )
          }
        },
      )
    },
  }
}
