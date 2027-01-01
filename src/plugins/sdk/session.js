import { windowStart } from './context.js'
// One revision-aware snapshot per panel. Serialize writes in submission order.
export function createSession(host) {
  const snapshots = new Map()
  const observers = new Set()
  const initial = Promise.withResolvers()
  let state
  let desired
  let started = false
  let tail = Promise.resolve()
  let epoch = 0
  let failure
  let syncError
  let revision = 0
  let draft
  let macroContext
  const can = (op) =>
    !!state?.permissions.includes(op) &&
    (!op.endsWith('.read') || !state.subscriptions || state.subscriptions.includes(op.slice(0, -5)))
  const failed = (error) => {
    host.ready(error?.message ?? String(error))
  }
  // A failed batch must not invalidate independently scheduled future writes.
  function schedule(task) {
    const promise = tail.then(task)
    tail = promise.then(
      () => undefined,
      () => undefined,
    )
    return promise
  }
  const read = (key) => {
    if (syncError) throw syncError
    if (!can(`${key}.read`) || !snapshots.has(key)) throw Error(`Missing snapshot: ${key}`)
    return snapshots.get(key)
  }
  function argsFor(key, first) {
    if (key === 'messages')
      return { limit: 256, ...(state.automatic && { outline: true }), ...(can('messages.swipes') && { swipes: true }) }
    if (key === 'preset' && first && state.automatic) return { scripts: true }
    if (key === 'variables' || key === 'storage') return { sdk: true }
    return {}
  }
  function changed(current, next) {
    const content =
      !current || (current.contentRevision ?? current.revision) !== (next.contentRevision ?? next.revision)
    const preset = !current || next.presetRevision !== current.presetRevision
    const books = !current || (next.booksRevision ?? next.revision) !== (current.booksRevision ?? current.revision)
    const variables = content || next.variablesRevision !== current?.variablesRevision
    const changes = {
      preset,
      regex: preset || next.regexRevision !== current.regexRevision,
      characterRegex: !current || next.regexRevision !== current.regexRevision,
      globalRegex: !current || next.regexRevision !== current.regexRevision,
      messages: content,
      variables,
      books,
      documents: variables || preset,
      characterVariables: variables,
      global: variables,
      storage: content,
    }
    return Object.keys(changes).filter((key) => changes[key])
  }
  async function update(keys, at, first = false) {
    const pending = keys.filter((key) => can(`${key}.read`))
    const bundled = pending.filter((key) => key !== 'messages' && key !== 'preset')
    // V1 embedders expose individual reads. Select the transport up front, never retry a rejected batch.
    const batch = bundled.length > 1 && typeof host.snapshot === 'function' ? host.snapshot(bundled, at) : undefined
    const values = await Promise.all(
      pending.map(async (key) => {
        const index = bundled.indexOf(key)
        if (!batch || index < 0) return host.data(`${key}.read`, argsFor(key, first), at)
        const result = await batch
        if (result.values.length !== bundled.length) throw Error('Incomplete snapshot')
        return { revision: result.revision, result: result.values[index] }
      }),
    )
    if (at < revision || values.some((v) => v.revision !== at)) throw Error('Stale chat snapshot')
    syncError = undefined
    revision = at
    for (const [i, key] of pending.entries()) snapshots.set(key, values[i].result)
    for (const fn of observers) fn(pending)
  }
  async function refresh() {
    while (desired) {
      const next = desired
      const prior = state
      desired = undefined
      if (next.revision < revision) continue
      state = next
      try {
        await update(changed(syncError ? undefined : prior, next), next.revision, !prior)
      } catch (error) {
        state = prior
        if (desired) continue
        syncError = error
        throw error
      }
    }
  }
  // Low-level clients do not start a snapshot subscription until they initialize the SDK.
  function initialize() {
    if (!started) {
      started = true
      host.onState((next) => {
        if (next.mode !== 'live') return
        if (!Number.isSafeInteger(next.revision)) {
          initial.reject(Error('This panel requires an active chat'))
          return
        }
        if (desired?.revision > next.revision) return
        desired = next
        return schedule(refresh).then(initial.resolve, (error) => {
          initial.reject(error)
          if (state) failed(error)
        })
      })
    }
    return initial.promise
  }
  async function flush() {
    await initialize()
    await tail
    if (syncError) throw syncError
    if (failure) {
      const error = failure
      failure = undefined
      throw error
    }
  }
  async function synchronize(at) {
    await flush()
    if (at < revision) throw Error('Chat has changed')
    if (at > revision) {
      await update(['messages', 'variables', 'documents', 'characterVariables', 'global', 'books'], at)
    }
  }
  function write(key, args, options = {}) {
    if (!can(`${key}.write`) || !snapshots.has(key)) throw Error(`Permission denied: ${key}.write`)
    if (draft) throw Error('Persistent writes are unavailable while preparing a turn')
    const batch = epoch
    const expected = revision
    const task = schedule(async () => {
      if (batch !== epoch) throw Error('A preceding write failed')
      if (syncError) throw syncError
      if (key === 'messages' && expected !== revision) throw Error('Chat has changed')
      const input = typeof args === 'function' ? args() : args
      const response = await host.data(`${key}.write`, input, revision, options)
      revision = response.revision
      const keys = [key]
      if (key === 'messages') keys.push('documents', 'variables', 'characterVariables')
      if (key === 'preset') keys.push('regex')
      if (key === 'regex') keys.push('characterRegex')
      if (key === 'characterRegex') keys.push('regex')
      try {
        await update(keys, revision)
      } catch (error) {
        syncError = error
        throw error
      }
      return read(key)
    })
    task.catch((error) => {
      if (epoch !== batch) return
      epoch++
      if (typeof args === 'function') {
        failure = error
        failed(error)
      }
    })
    return task
  }
  async function generateDraftResult(request) {
    if (draft) throw Error('Generation is unavailable while preparing a turn')
    if (!state) await initialize()
    if (!can('generation.draft')) throw Error('Missing generation.draft permission')
    await flush()
    if (draft || state.busy) throw Error('Chat is busy')
    const { result, finishReason, usage, truncated } = await host.data('generation.draft', request, revision)
    return { text: result, finishReason, truncated: !!truncated, usage }
  }
  return {
    can,
    read,
    write,
    failed,
    flush,
    synchronize,
    initialize,
    get pluginId() {
      return state?.pluginId
    },
    get revision() {
      return revision
    },
    get automatic() {
      return state?.automatic
    },
    get language() {
      return state?.language
    },
    get macroContext() {
      return macroContext
    },
    observe: (fn) => observers.add(fn),
    draft: () => draft,
    async withDraft(rows, fn, environment) {
      if (draft) throw Error('Concurrent script drafts')
      draft = rows
      macroContext = environment
      try {
        return await fn()
      } finally {
        draft = undefined
        macroContext = undefined
      }
    },
    generateDraftResult,
    async generateDraft(request) {
      return (await generateDraftResult(request)).text
    },
    async cancelDraft() {
      return (await host.data('generation.draft', { cancel: true }, revision)).result
    },
    async executeProgram(name, source) {
      if (!state) await initialize()
      if (!can('commands.write')) throw Error('Missing commands.write permission')
      if (draft) throw Error('Commands are unavailable while preparing a turn')
      const batch = epoch
      return schedule(async () => {
        if (syncError) throw syncError
        if (draft || epoch !== batch) throw Error('Chat has changed')
        const response = await host.data('commands.write', { name, source }, revision)
        if (response.revision !== revision) {
          revision = response.revision
          try {
            await update(['messages', 'variables', 'documents', 'characterVariables'], revision)
          } catch (error) {
            syncError = error
            throw error
          }
        }
        if (response.result?.draft) {
          if (!can('generation.draft')) throw Error('Missing generation.draft permission')
          return (await host.data('generation.draft', response.result.draft, revision)).result
        }
        return response.result
      })
    },
    async history(through) {
      return (await host.data('messages.read', { ...argsFor('messages'), through }, revision)).result
    },
    async prefetchMessages(first = 0) {
      await flush()
      if (draft) throw Error('Cannot load older messages during prompt assembly')
      if (!Number.isSafeInteger(first) || first < 0) throw RangeError('Invalid starting message')
      return schedule(async () => {
        const current = read('messages')
        const docs = can('documents.read') ? read('documents') : undefined
        const chunks = [current.messages]
        const older = {}
        let start = windowStart(current)
        if (start <= first) return
        let size = 0
        while (start > first) {
          const before = chunks.at(-1)[0].id
          const [page, variables] = await Promise.all([
            host.data(
              'messages.read',
              { before, limit: Math.min(start - first, 256), swipes: can('messages.swipes') },
              revision,
            ),
            docs && host.data('documents.read', { before }, revision),
          ])
          const { messages, total } = page.result
          if (
            page.revision !== revision ||
            total !== start ||
            !messages.length ||
            (variables && variables.revision !== revision)
          )
            throw Error('Stale history page')
          size += JSON.stringify(messages).length + (variables ? JSON.stringify(variables.result.messages).length : 0)
          if (size > 8 * 1024 * 1024) throw Error('Requested history exceeds the script memory limit')
          chunks.push(messages)
          if (variables) Object.assign(older, variables.result.messages)
          const olderStart = windowStart(page.result)
          if (olderStart >= start) throw Error('Invalid history window')
          start = olderStart
        }
        snapshots.set('messages', {
          ...current,
          messages: chunks.reverse().flat(),
          start,
          earlier: current.earlier?.slice(0, start),
        })
        if (docs) snapshots.set('documents', { ...docs, messages: { ...older, ...docs.messages } })
        for (const fn of observers) fn(['messages'])
      })
    },
    async refreshChat() {
      await flush()
      await update(['messages', 'documents'], revision)
    },
  }
}
