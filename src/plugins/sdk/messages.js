import { hiddenFloor, windowStart } from './context.js'

export function messageApi(ctx) {
  const windows = new WeakMap()
  // 用公开快照的绝对楼层定位，跳过隐藏项时也不压缩后面的楼层。

  function view() {
    const draft = ctx.draft()
    const snapshot = ctx.read('messages')
    const { messages } = snapshot
    const length = draft?.length ?? snapshot.total
    const start = windowStart(snapshot)
    let byFloor = windows.get(snapshot)
    if (!draft && !byFloor) {
      byFloor = new Map(messages.map((item) => [item.index, item]))
      windows.set(snapshot, byFloor)
    }
    function at(index) {
      if (!Number.isSafeInteger(index)) throw RangeError('Invalid message index')
      const offset = index < 0 ? length + index : index
      const current = draft ? draft[offset] : (byFloor.get(offset) ?? (offset >= start ? hiddenFloor : undefined))
      if (!current || offset < 0 || offset >= length) throw RangeError('Message is outside the shared history window')
      const role = current.system ? 'system' : draft ? (current.is_user ? 'user' : 'assistant') : current.role
      const byline = snapshot.members.find((m) => m.role === role)?.name
      const name = current.name ?? byline ?? (role === 'user' ? 'User' : 'NoBot')
      const header = { message_id: offset, role, name, is_hidden: current.is_system === true }
      const text = draft || header.is_hidden ? current.mes : current.text
      return { current, header, text }
    }
    return { at, length, draft, snapshot }
  }

  function documentFor(id) {
    if (!id || !ctx.can('documents.read')) return
    return ctx.read('documents').messages[id] ?? { token: `message/${id}/0`, values: {} }
  }

  function getChatMessages(range, { role = 'all', hide_state = 'all', include_swipes = false } = {}) {
    const { at, length, snapshot } = view()
    const source = String(range).replace(/\{\{lastMessageId\}\}/gi, String(length - 1))
    const match = /^(-?\d+)(?:-(-?\d+))?$/.exec(source)
    if (!match || !length) return []
    const index = (n) => (n < 0 ? n + length : n)
    const first = index(Number(match[1]))
    const last = index(Number(match[2] ?? match[1]))
    const result = []
    const end = Math.min(length - 1, Math.max(first, last))
    for (let i = Math.max(0, Math.min(first, last)); i <= end; i++) {
      const { current, header, text } = at(i)
      if (role !== 'all' && role !== header.role) continue
      if (hide_state !== 'all' && (hide_state === 'hidden') !== header.is_hidden) continue
      const data = current.data ?? documentFor(current.id)?.values ?? {}
      const extra = current.extra ?? {}
      if (!include_swipes) {
        result.push({ ...header, message: text, data, extra })
        continue
      }
      if ((current.swipe ?? current.swipe_id) !== undefined && !snapshot.swipes)
        throw Error('Missing messages.swipes permission')
      const swipe_id = current.swipe ?? current.swipe_id ?? 0
      const swipes = current.swipes?.slice() ?? [text]
      if (swipe_id >= swipes.length) throw Error('Swipe data is unavailable in this history window')
      swipes[swipe_id] = text
      result.push({
        ...header,
        swipe_id,
        swipes,
        swipes_data: swipes.map((_, n) => (n === swipe_id ? data : {})),
        swipes_info: swipes.map((_, n) => (n === swipe_id ? extra : (current.swipeExtras?.[n] ?? {}))),
      })
    }
    return structuredClone(result)
  }

  function refreshMode(options) {
    const refresh = options?.refresh ?? 'affected'
    if (!['none', 'affected', 'all'].includes(refresh)) throw Error('Invalid message refresh mode')
    return { refresh }
  }

  async function setChatMessages(rows, options) {
    const { at, draft, snapshot } = view()
    const refresh = refreshMode(options)
    const updates = new Map()
    for (const patch of rows) {
      const { header } = at(patch.message_id)
      if (header.is_hidden) throw Error('Hidden floors are read-only')
      updates.set(header.message_id, { ...updates.get(header.message_id), ...patch })
    }
    const edits = []
    const temporary = []
    for (const [i, patch] of updates) {
      const { current, header, text } = at(i)
      const { message_id: _id, role, name, message, is_hidden, data, extra, swipe_id, ...unknown } = patch
      if (Object.keys(unknown).length) throw Error('Replacing a branch with a swipe array is unsupported')
      if ((name !== undefined && name !== header.name) || (role !== undefined && role !== header.role))
        throw Error('Changing the speaker of an existing message is unsupported')
      if (message !== undefined && typeof message !== 'string') throw TypeError('Expected message text')
      if (is_hidden !== undefined && typeof is_hidden !== 'boolean') throw TypeError('Expected a visibility flag')
      const doc = data === undefined ? undefined : documentFor(current.id)
      const dataChanged =
        data !== undefined && JSON.stringify(data) !== JSON.stringify(current.data ?? doc?.values ?? {})
      if (draft) {
        if (dataChanged || swipe_id !== undefined || (is_hidden !== undefined && is_hidden !== header.is_hidden))
          throw Error('Only temporary text and metadata edits are allowed during generation')
        if (current.reference && (message !== text || extra !== undefined))
          throw Error('Cannot change a history reference')
        temporary.push({ current, message, extra: structuredClone(extra) })
        continue
      }
      if (extra !== undefined && (!extra || typeof extra !== 'object' || Array.isArray(extra)))
        throw TypeError('Expected a metadata object')
      if (swipe_id !== undefined) {
        if (updates.size > 1 || data !== undefined || message !== undefined || is_hidden !== undefined)
          throw Error('Select a swipe separately from message edits')
        if (!snapshot.swipes) throw Error('Missing messages.swipes permission')
        await ctx.write(
          'messages',
          { select: current.id, index: swipe_id, ...(extra !== undefined && { extra: structuredClone(extra) }) },
          refresh,
        )
        return
      }
      const edit = { id: current.id }
      if (extra !== undefined) edit.extra = structuredClone(extra)
      if (message !== undefined && message !== text) edit.text = message
      if (is_hidden === true) edit.hide = true
      if (dataChanged) {
        if (!doc) throw Error('Missing documents.read permission')
        edit.document = { token: doc.token, values: structuredClone(data) }
      }
      if (Object.keys(edit).length > 1) edits.push(edit)
    }
    // Never let provisional edits reach the persistent store or partially apply a rejected batch.
    for (const { current, message, extra } of temporary) {
      if (message !== undefined) current.mes = message
      if (extra !== undefined) current.extra = extra
    }
    if (edits.length) await ctx.write('messages', edits, refresh)
  }

  async function createChatMessages(rows, options = {}) {
    if (ctx.draft()) throw Error('Cannot create messages during generation')
    const position = options.insert_before ?? options.insert_at ?? 'end'
    if (position !== 'end' && position !== view().length)
      throw Error('Inserting messages into an existing branch is unsupported')
    const append = rows.map(({ role, name, message, is_hidden, extra, data }) => {
      if (extra !== undefined && (!extra || typeof extra !== 'object' || Array.isArray(extra)))
        throw TypeError('Expected a metadata object')
      return {
        role,
        text: message,
        ...(name !== undefined && { name }),
        ...(is_hidden !== undefined && { hide: is_hidden }),
        ...(data !== undefined && { data }),
        ...(extra !== undefined && { extra: structuredClone(extra) }),
      }
    })
    if (append.length) await ctx.write('messages', { append }, refreshMode(options))
  }

  async function deleteChatMessages(ids, options) {
    if (ctx.draft()) throw Error('Cannot delete messages during generation')
    if (!ctx.can('messages.delete')) throw Error('Missing messages.delete permission')
    const { at } = view()
    const remove = [
      ...new Set(
        ids.map((index) => {
          const { current, header } = at(index)
          if (header.is_hidden) throw Error('Hidden floors are read-only')
          return current.id
        }),
      ),
    ]
    if (remove.length) await ctx.write('messages', { delete: remove }, refreshMode(options))
  }

  return {
    getChatMessages,
    getLastMessageId: () => view().length - 1,
    setChatMessages,
    setChatMessage: (message, id, options) => setChatMessages([{ message_id: id, message }], options),
    createChatMessages,
    deleteChatMessages,
  }
}
