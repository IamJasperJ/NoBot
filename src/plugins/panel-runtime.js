// Browser SDK. This runs inside the sandbox, never in the Node.js process.
;(() => {
  const { port1, port2 } = new MessageChannel()
  const listeners = new Set()
  const events = new Map()
  const requests = new Map()
  let serial = 0
  let state
  let currentRevision = 0
  const filters = new Map()
  function register(name, fn) {
    if (typeof fn !== 'function') throw new TypeError('Invalid filter handler')
    filters.set(name, fn)
    port1.postMessage({ type: 'filter', name, value: true })
    return () => {
      if (filters.get(name) !== fn) return
      filters.delete(name)
      port1.postMessage({ type: 'filter', name, value: false })
    }
  }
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
      return register('dialogue', fn)
    },
    inject(fn) {
      return register('injections', fn)
    },
    prompt(fn) {
      return register('prompt', fn)
    },
    device(args) {
      return call({ type: 'device', args })
    },
    async snapshot(keys, revision = currentRevision) {
      if (requests.size >= 12) throw new Error('Too many pending requests')
      return call({ type: 'snapshot', keys, revision })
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
    if (event.data.type === 'filter') {
      const reply = event.ports[0]
      const { name, value, meta } = event.data
      Promise.resolve()
        .then(() => filters.get(name)(value, meta))
        .then((result) => reply.postMessage({ value: result }))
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
    // Theme floating content separately from its transparent document canvas.
    document.documentElement.style.setProperty('--panel-theme', state.theme)
    for (const fn of listeners) fn(state)
  }
  const failed = () => port1.postMessage({ type: 'error' })
  addEventListener('error', failed)
  addEventListener('unhandledrejection', failed)
  parent.postMessage('nobot.panel', '*', [port2])
})()
