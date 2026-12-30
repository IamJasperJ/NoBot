import { hiddenFloor, loadRows } from './context.js'

const positions = ['before', 'after', 'noteBefore', 'noteAfter', 'depth', 'exampleBefore', 'exampleAfter', 'outlet']
// Deliver one read-only aggregate rather than exposing private scan passes, unselected entries or prompt text.
function scanSummary(entries, scan, preview) {
  const selected = new Map()
  for (const [index, item] of entries.entries()) {
    const key = item.world === undefined ? `public.${index}` : `${item.world}.${item.uid}`
    selected.set(selected.has(key) ? item.entryId : key, { ...item, position: positions.indexOf(item.position) })
  }
  const visible = [...selected.values()]
  return {
    entries,
    state: { current: scan?.state, next: 0, loopCount: scan?.passes },
    new: { all: visible.slice(scan?.start), successful: visible.slice(scan?.start) },
    activated: { entries: selected, text: '' },
    sortedEntries: visible.slice(),
    budget: { current: scan?.budget, overflowed: !!scan?.overflowed },
    dryRun: preview,
    preview,
  }
}
export function startDialogue(ctx, host, getContext, { tavern_events, eventEmit }) {
  // Automatic scripts subscribe only after initialization. Publish their initial context once here.
  async function opened() {
    const view = getContext()
    await eventEmit(tavern_events.CHAT_CHANGED, view.chatId)
    const player = ctx.read('messages').members.find((m) => m.role === 'user')
    if (player) await eventEmit(tavern_events.PERSONA_CHANGED, player.name)
    await eventEmit(tavern_events.OAI_PRESET_CHANGED_AFTER)
    await eventEmit(tavern_events.PRESET_CHANGED, { apiId: 'openai', name: ctx.read('preset').name })
  }
  void opened().catch(ctx.failed)
  function createTurn(rows, earlier = '', id, speaker) {
    const namespace = `nobot:message:${crypto.getRandomValues(new Uint32Array(4)).join('-')}:`
    // 提示词中的不透明引用按可见顺序编号，脚本数组始终使用包含隐藏项的真实楼层。
    let visible = 0
    for (let i = 0; i < earlier.length; i++) {
      rows[i] =
        earlier[i] === 'h'
          ? hiddenFloor
          : { is_user: earlier[i] === 'u', is_system: false, mes: namespace + visible++, reference: true }
    }
    const latest = (user) => rows.findLast((row) => row && !row.reference && !row.is_system && row.is_user === user)
    const player = rows.findLast((row) => row && !row.is_system)
    const preceding = rows.findLast((row) => row && !row.is_system && row !== player)
    const originalUser = player?.mes
    const originalAssistant = preceding?.mes
    function changedDialogue() {
      if (
        !player?.is_user ||
        !preceding ||
        preceding.is_user ||
        preceding.reference ||
        player.mes === originalUser ||
        preceding.mes === originalAssistant
      )
        return
      if (player.mes.includes(namespace) || preceding.mes.includes(namespace)) throw Error('Invalid dialogue reference')
      if (player.extra && JSON.stringify(player.extra).includes(namespace)) throw Error('Invalid metadata reference')
      return { user: player.mes, assistant: preceding.mes, ...(player.extra && { extra: player.extra }) }
    }
    async function context({ text, activated, scan }, { preview }) {
      const user = latest(true)
      const assistant = latest(false)
      const before = [user?.mes, assistant?.mes]
      if (!preview && text !== undefined) await eventEmit(tavern_events.MESSAGE_SENT, rows.length - 1)
      const entries = activated.map((entry) => {
        if (!('bookId' in entry)) return { position: entry.position }
        const { bookId, entryId, uid, bookName, position } = entry
        return { bookId, entryId, uid, world: bookName, position }
      })
      await eventEmit(tavern_events.WORLDINFO_SCAN_DONE, scanSummary(entries, scan, preview))
      if (!preview && entries.length) await eventEmit(tavern_events.WORLD_INFO_ACTIVATED, entries)
      if ([user, assistant].some((row) => row?.mes?.includes(namespace)))
        throw Error('An unread reference cannot become dialogue')
      return {
        stage: 'context',
        ...(user?.mes !== before[0] && { user: user.mes }),
        ...(assistant?.mes !== before[1] && { assistant: assistant.mes }),
      }
    }
    async function prompt({ messages, params }, meta) {
      const originals = messages.map((m, i) => ({
        role: m.role,
        content: m.content ?? namespace + (m.position ?? `locked-${i}`),
        ...(m.name && { name: m.name }),
      }))
      const source = new Map(originals.map((m, i) => [m, i]))
      const chat = originals.slice()
      await eventEmit(tavern_events.CHAT_COMPLETION_PROMPT_READY, { chat, dryRun: meta.preview, preview: meta.preview })
      const settings = { ...structuredClone(params), messages: chat, chat_completion_source: 'custom' }
      await eventEmit(tavern_events.CHAT_COMPLETION_SETTINGS_READY, settings, {
        customProviderId: undefined,
        dryRun: meta.preview,
        preview: meta.preview,
      })
      // Keep identity, order and role under host control. Never pass opaque references back as text.
      const kept = new Set()
      let last = -1
      for (const m of settings.messages) {
        const index = source.get(m)
        if (
          index === undefined ||
          index <= last ||
          messages[index].role !== m.role ||
          messages[index].name !== m.name ||
          typeof m.content !== 'string'
        )
          throw Error('Unsupported change to prompt order or identity')
        last = index
        kept.add(m)
      }
      const edits = []
      for (const [index, m] of originals.entries()) {
        const row = messages[index]
        const text = kept.has(m) ? m.content : null
        const original = row.content ?? namespace + (row.position ?? `locked-${index}`)
        if (text === original) continue
        if (row.readonly || (row.content === undefined && text !== null) || text?.includes(namespace))
          throw Error('A protected prompt row cannot be changed')
        edits.push({ index, text })
      }
      const controls = {}
      const fields = new Set(['temperature', 'top_p', 'frequency_penalty', 'presence_penalty', 'seed', 'stop'])
      for (const key of new Set([...Object.keys(settings), ...Object.keys(params)])) {
        if (
          key === 'messages' ||
          key === 'chat_completion_source' ||
          JSON.stringify(settings[key]) === JSON.stringify(params[key])
        )
          continue
        if (!fields.has(key) || settings[key] === undefined) throw Error('Unsupported request control')
        if (key === 'stop' && settings[key].some((text) => text.includes(namespace)))
          throw Error('Invalid stop sequence')
        controls[key] = settings[key]
      }
      const dialogue = changedDialogue()
      return {
        stage: 'prompt',
        edits,
        ...(dialogue && { dialogue }),
        ...(Object.keys(controls).length && { controls }),
      }
    }
    return {
      id,
      speaker,
      rows,
      process: (stage, meta) => (stage.stage === 'context' ? context(stage, meta) : prompt(stage, meta)),
    }
  }

  let owner
  function release(id) {
    if (owner?.id !== id) return
    owner.done.resolve()
    owner = undefined
  }
  host.on('prompt.closed', ({ turn }) => release(turn))
  async function begin(stage, meta) {
    const op = meta.operation
    let history = ctx.read('messages')
    const tail = history.messages.at(-1)
    if (op.type === 'retry' && (tail?.id !== op.id || tail.index !== history.total - 1))
      history = await ctx.history(op.id)
    const rows = []
    loadRows(rows, history)
    if (stage.restored) {
      const player = rows[history.messages.at(-2).index]
      const assistant = rows[history.messages.at(-3).index]
      player.mes = stage.restored.user
      if (stage.restored.extra) player.extra = stage.restored.extra
      assistant.mes = stage.restored.assistant
    }
    if (op.type === 'retry' && op.mode === 'regenerate') rows.pop()
    if (stage.text !== undefined)
      rows.push({ is_user: true, mes: stage.text, name: getContext().name1, is_system: false })
    return { ...createTurn(rows, history.earlier, meta.turn, stage.speaker), environment: stage.environment }
  }
  host.prompt(async (stage, meta) => {
    const opening = stage.stage === 'context'
    while (opening && owner) {
      if (owner.id === meta.turn) throw Error('Duplicate prompt stage')
      await owner.done.promise
    }
    if (opening)
      owner = { id: meta.turn, speaker: stage.speaker, revision: meta.revision, done: Promise.withResolvers() }
    if (
      ctx.draft() ||
      !owner ||
      owner.id !== meta.turn ||
      owner.speaker !== stage.speaker ||
      owner.revision !== meta.revision
    )
      throw Error('Stale prompt stage')
    try {
      const active = owner
      await ctx.synchronize(meta.revision)
      if (opening) active.turn = await begin(stage, meta)
      if (owner !== active) throw Error('Script turn cancelled')
      const turn = owner.turn
      return await ctx.withDraft(turn.rows, () => turn.process(stage, meta), turn.environment)
    } catch (error) {
      release(meta.turn)
      throw error
    } finally {
      if (!opening) release(meta.turn)
    }
  })
}
