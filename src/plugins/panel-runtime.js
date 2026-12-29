// Browser SDK. This runs inside the sandbox, never in the Node.js process.
;(() => {
  const { port1, port2 } = new MessageChannel()
  const listeners = new Set()
  const events = new Map()
  const requests = new Map()
  let serial = 0
  let state
  let currentRevision = 0
  let prepare
  function call(message) {
    return new Promise((resolve, reject) => {
      const id = ++serial
      port1.postMessage({ ...message, id })
      requests.set(id, { resolve, reject })
    })
  }
  window.NoBot = Object.freeze({
    ready(error) {
      port1.postMessage({ type: 'ready', error: error ? String(error).slice(0, 240) : undefined })
    },
    setRegions(bounds) {
      port1.postMessage({ type: 'regions', bounds })
    },
    display(tags) {
      port1.postMessage({ type: 'filter', name: 'display', value: tags })
    },
    prepare(fn) {
      if (typeof fn !== 'function') throw new TypeError('Invalid dialogue handler')
      prepare = fn
      port1.postMessage({ type: 'filter', name: 'dialogue', value: true })
      return () => {
        if (prepare === fn) {
          prepare = undefined
          port1.postMessage({ type: 'filter', name: 'dialogue', value: false })
        }
      }
    },
    device(args) {
      return call({ type: 'device', args })
    },
    async data(op, args = {}, revision = currentRevision) {
      if (!state?.permissions?.includes(op)) throw new Error(`Permission denied: ${op}`)
      if (!Number.isSafeInteger(revision) || revision < 0) throw new Error('Invalid chat revision')
      if (requests.size >= 12) throw new Error('Too many pending requests')
      const response = await call({ type: 'data', op, args, revision })
      // A successful write may precede the corresponding React state update.
      currentRevision = Math.max(currentRevision, response.revision)
      return response
    },
    on(name, fn) {
      if (!events.has(name)) events.set(name, new Set())
      const callbacks = events.get(name)
      callbacks.add(fn)
      return () => callbacks.delete(fn)
    },
    onState(fn) {
      listeners.add(fn)
      if (state) fn(state)
      return () => listeners.delete(fn)
    },
    patch(values) {
      port1.postMessage({ type: 'patch', values })
    },
  })
  port1.onmessage = (event) => {
    if (event.data.type === 'prepare') {
      const reply = event.ports[0]
      const { value, revision, preview, operation, history } = event.data
      Promise.resolve()
        .then(() => prepare(value ?? {}, { revision, preview, operation, history }))
        .then(({ history, ...dialogue }) =>
          reply.postMessage({
            projection: { dialogue: Object.keys(dialogue).length ? dialogue : undefined, history },
          }),
        )
        .catch(() => reply.postMessage({ error: true }))
        .finally(() => reply.close())
      return
    }
    if (event.data.type === 'result') {
      const { id, error, value } = event.data
      const request = requests.get(id)
      requests.delete(id)
      if (request) error ? request.reject(new Error(error)) : request.resolve(value)
      return
    }
    if (event.data.type === 'event') {
      for (const fn of events.get(event.data.name) ?? []) {
        try {
          Promise.resolve(fn(Object.freeze(event.data.detail))).catch(failed)
        } catch {
          failed()
        }
      }
      return
    }
    currentRevision = Math.max(currentRevision, event.data.revision ?? 0)
    state = Object.freeze(event.data)
    Object.freeze(state.values)
    document.documentElement.lang = state.language
    document.documentElement.style.colorScheme = state.theme
    for (const fn of listeners) fn(state)
  }
  const failed = () => port1.postMessage({ type: 'error' })
  addEventListener('error', failed)
  addEventListener('unhandledrejection', failed)
  parent.postMessage('nobot.panel', '*', [port2])
})()
