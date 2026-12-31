// The host dispatches observations, not prompt mutations. Serialize them independently of the SDK write queue.
export function observeLifecycle(ctx, host, { tavern_events: types, eventEmit: emit }) {
  let tail = Promise.resolve()
  function enqueue(callback) {
    tail = tail.then(callback).catch(ctx.failed)
    return tail
  }
  let active
  host.on('generation.started', (detail) => {
    if (active?.id === detail.attempt) return
    const type = ['ask', 'auto', 'follow'].includes(detail.operation) ? 'normal' : detail.operation
    active = {
      id: detail.attempt,
      type,
      text: '',
      speaker: -1,
      sent: detail.operation === 'ask' && ctx.automatic && !detail.resumed,
    }
    return enqueue(async () => {
      await emit('nobot.generation.started', detail)
      const options = { automatic_trigger: detail.automatic, force_chid: detail.actor, resumed: detail.resumed }
      await emit(types.GENERATION_STARTED, type, options, false)
      // A resumed stream observes an existing turn. Its input commands must not be replayed.
      if (!detail.resumed) await emit(types.GENERATION_AFTER_COMMANDS, type, options, false)
    })
  })
  host.on('generation.stream', (detail) => {
    if (!active || detail.attempt !== active.id || !ctx.can('messages.read')) return
    if (active.speaker !== detail.speaker) {
      active.speaker = detail.speaker
      active.text = ''
    }
    if (detail.offset > active.text.length) return
    active.text = active.text.slice(0, detail.offset) + detail.text
    const text = active.text
    return enqueue(async () => {
      await emit('nobot.generation.stream', detail)
      await emit(types.STREAM_TOKEN_RECEIVED, text)
    })
  })
  host.on('generation.finished', async (detail) => {
    const run = active
    if (!run || detail.attempt !== run.id || run.finished) return
    run.finished = true
    let count
    if (ctx.can('messages.read')) {
      try {
        if (detail.saved && detail.revision > ctx.revision) await ctx.synchronize(detail.revision)
        count = ctx.read('messages').total
      } catch (error) {
        ctx.failed(error)
      }
    }
    if (active === run) active = undefined
    return enqueue(async () => {
      try {
        if (detail.status === 'cancelled') await emit(types.GENERATION_STOPPED)
        else if (detail.status === 'failed') await emit(types.GENERATION_FAILED, { code: detail.code })
        await emit('nobot.generation.finished', detail)
      } finally {
        await emit(types.GENERATION_ENDED, count)
      }
    })
  })
  host.on('history.loaded', (detail) =>
    enqueue(async () => {
      await emit('nobot.history.loaded', detail)
      await emit(types.MORE_MESSAGES_LOADED)
    }),
  )
  return {
    enqueue,
    get type() {
      return active?.type
    },
    get sent() {
      return !!active?.sent
    },
  }
}
