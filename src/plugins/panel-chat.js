// This projection contains only the server-authorized window of the selected branch.
// Stable message IDs stay in the private baseline, so reordering rows cannot retarget an edit.
;(() => {
  const eventTypes = Object.freeze({
    CHAT_CHANGED: 'chat_id_changed',
    MESSAGE_RECEIVED: 'message_received',
    MESSAGE_SENT: 'message_sent',
    MESSAGE_UPDATED: 'message_updated',
    MESSAGE_EDITED: 'message_edited',
    MESSAGE_SWIPED: 'message_swiped',
    MESSAGE_DELETED: 'message_deleted',
  })
  const listeners = new Map()
  const eventSource = Object.freeze({
    on(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type).add(fn)
      return () => listeners.get(type)?.delete(fn)
    },
    removeListener(type, fn) {
      listeners.get(type)?.delete(fn)
    },
    async emit(type, ...args) {
      for (const fn of listeners.get(type) ?? []) await fn(...args)
    },
  })
  const chat = []
  let current
  let revision
  let baseline = new Map()
  let contentVersion
  let desired
  let loading
  function row(m) {
    return { name: m.name, mes: m.text, swipe_id: m.swipe, is_user: m.role === 'user', is_system: false }
  }
  async function publish(snapshot) {
    const { result, revision: at } = snapshot
    const prior = current
    const before = baseline
    const changes = []
    baseline = new Map()
    chat.length = 0
    chat.length = result.total
    for (const m of result.messages) {
      const old = before.get(m.index)
      const entry = row(m)
      chat[m.index] = entry
      baseline.set(m.index, { ...m, entry })
      if (!prior) continue
      if (m.index >= prior.total)
        changes.push([m.role === 'user' ? eventTypes.MESSAGE_SENT : eventTypes.MESSAGE_RECEIVED, m.index])
      else if (old && old.id !== m.id) changes.push([eventTypes.MESSAGE_SWIPED, m.index])
      else if (old && (old.text !== m.text || old.entry.mes !== m.text))
        changes.push([eventTypes.MESSAGE_EDITED, m.index], [eventTypes.MESSAGE_UPDATED, m.index])
    }
    current = result
    revision = at
    if (!prior) changes.push([eventTypes.CHAT_CHANGED, String(result.chatId)])
    else if (prior.total > result.total) changes.push([eventTypes.MESSAGE_DELETED, result.total])
    for (const change of changes) await eventSource.emit(...change)
  }
  async function refresh() {
    while (desired) {
      const request = desired
      desired = undefined
      try {
        const next = await NoBot.data('messages.read', { limit: 256 }, request.revision)
        if (!desired && (revision === undefined || revision <= next.revision)) await publish(next)
      } catch (error) {
        if (!desired) throw error
      }
    }
  }
  function watch(state) {
    if (state.mode !== 'live' || !state.permissions.includes('messages.read')) return
    const version = state.contentRevision ?? state.revision
    if (version === contentVersion) {
      if (current && !loading) revision = Math.max(revision, state.revision)
      return
    }
    contentVersion = version
    desired = state
    if (!loading)
      loading = refresh()
        .catch((err) => {
          contentVersion = undefined
          throw err
        })
        .finally(() => {
          loading = undefined
        })
  }
  let initialized
  async function loadChat({ refresh = false } = {}) {
    // Module evaluation and delivery of the initial permissions can finish in either order.
    initialized ??= new Promise((resolve) =>
      NoBot.onState((state) => {
        watch(state)
        resolve()
      }),
    )
    await initialized
    await loading
    if (refresh && current) {
      const snapshot = await NoBot.data('messages.read', { limit: 256 })
      if (snapshot.revision >= revision) await publish(snapshot)
    }
    if (!current) throw Error('Missing messages.read permission')
    return getContext()
  }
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
    if (!updates.length) return
    const before = baseline
    const response = await NoBot.data('messages.write', updates, revision)
    if (before === baseline) {
      const byId = new Map(updates.map((edit) => [edit.id, edit.text]))
      for (const message of baseline.values()) if (byId.has(message.id)) message.text = byId.get(message.id)
    }
    revision = Math.max(revision, response.revision)
  }
  function getContext() {
    if (!current) throw Error('Call NoBot.loadChat() before reading the chat')
    const characters = current.members.filter((m) => m.role === 'assistant')
    return {
      chat,
      chatId: String(current.chatId),
      getCurrentChatId: () => String(current.chatId),
      name1: current.members.find((m) => m.role === 'user')?.name ?? 'User',
      name2: characters[0]?.name ?? 'NoBot',
      characters,
      characterId: characters.length === 1 ? 0 : undefined,
      eventSource,
      eventTypes,
      saveChat,
      hasChanges: () => edits().length > 0,
    }
  }
  window.NoBot = Object.freeze({ ...NoBot, loadChat, getContext })
})()
