// This module runs inside QuickJS. The only host reference is the narrow exchange function.
;(activate, exchange) => {
  const handlers = []
  const tickets = new Map()
  const signals = new WeakMap()
  let sequence = 0
  function invoke(method, value, id = 0, binary) {
    const result = exchange(method, id, JSON.stringify(value ?? null), binary)
    if (typeof result !== 'string') return result
    const { value: output, error } = JSON.parse(result)
    if (error) throw Object.assign(new Error(error), { code: error })
    return output
  }
  function task(method, data, signal) {
    const ticket = ++sequence
    return new Promise((resolve, reject) => {
      invoke('task', { method, ticket, data }, signals.get(signal))
      tickets.set(ticket, { resolve, reject })
    })
  }
  function cancellation(id) {
    const signal = Object.freeze({
      get aborted() {
        return invoke('aborted', null, id)
      },
      throwIfAborted() {
        if (this.aborted) throw new Error('Aborted')
      },
    })
    signals.set(signal, id)
    return signal
  }
  const lifetime = cancellation(0)
  function register(method, key, handler, scope) {
    if (typeof handler !== 'function') throw new TypeError('A handler is required')
    const index = handlers.push(handler) - 1
    invoke('register', { method, key, index, scope })
    return () => invoke('unregister', index)
  }
  const hooks = {
    transformInput: (fn, scope) => register('use', 'input', fn, scope),
    transformReply: (fn, scope) => register('use', 'reply', fn, scope),
    registerImageTool: (action, { execute, ...tool }, scope) => register('imageTool', { action, tool }, execute, scope),
    addImagePrompt: (key, handler, scope) => register('imagePrompt', key, handler, scope),
    registerTool: ({ execute, ...tool }, scope) => register('registerTool', tool, execute, scope),
  }
  for (const method of [
    'on',
    'use',
    'addPrompt',
    'addAsyncPrompt',
    'registerProgram',
    'registerCommand',
    'registerMacro',
    'registerTokenCounter',
  ]) {
    hooks[method] = (key, handler, scope) => register(method, key, handler, scope)
  }
  const bytes = Object.freeze({
    byteLength: (s) => invoke('size', s),
    from: (value, encoding) => {
      if (typeof value !== 'string') return new Uint8Array(value)
      return new Uint8Array(invoke('decode', { value, encoding }))
    },
  })
  globalThis.Buffer = bytes
  function sdk(config) {
    return Object.freeze({
      config: Object.freeze(config),
      signal: lifetime,
      hooks: Object.freeze(hooks),
      imageInput: (key, handler) => register('imageInput', key, handler),
      action: (key, handler) => register('action', key, handler),
      resource: (handler) => register('resource', null, handler),
      panel: (definition) => invoke('panel', definition),
      asset: (name) => invoke('asset', name),
      files: (op, signal = lifetime) => task('file', op, signal),
      http: (op, signal = lifetime) => task('http', op, signal),
      sleep: (ms, signal = lifetime) => task('sleep', ms, signal),
      randomInt: (limit) => invoke('random', limit),
      secret: (key) => invoke('secret', key),
      saveImage: (bytes) => {
        if (typeof bytes === 'string') return invoke('image', bytes)
        if (!(bytes instanceof Uint8Array)) throw new TypeError('Image bytes required')
        return invoke('image', null, 0, bytes.slice().buffer)
      },
      profiles: Object.freeze({
        list: () => task('profiles', { op: 'list' }, lifetime),
        get: (id) => task('profiles', { op: 'get', id }, lifetime),
        findByName: (name) => task('profiles', { op: 'findByName', name }, lifetime),
      }),
      variables: Object.freeze({
        read: (world) => invoke('variables.read', world),
        update: (world, token, patch) => invoke('variables.update', { world, token, patch }),
      }),
    })
  }
  return function dispatch(encoded) {
    const event = JSON.parse(encoded)
    if ('ticket' in event) {
      const ticket = tickets.get(event.ticket)
      tickets.delete(event.ticket)
      if (ticket) {
        if (event.error) ticket.reject(Object.assign(new Error(event.error), { code: event.error }))
        else ticket.resolve(event.value)
      }
      return '{}'
    }
    const { id, index, value, action } = event
    const signal = cancellation(id)
    if (action) {
      value.signal = signal
      value.expand = (text) => invoke('expand', text, id)
      value.avatar = (role) => invoke('avatar', role, id)
    }
    if (value?.replies) value.replies.scan = (marker, after) => invoke('scan', { marker, after }, id)
    const result = index === -1 ? activate(sdk(value)) : handlers[index](value, signal)
    if (result && typeof result.then === 'function') {
      result
        .then((data) => invoke('complete', { value: data }, id))
        .catch(() => invoke('complete', { failed: true }, id))
      return '{"pending":true}'
    }
    return JSON.stringify({ value: result })
  }
}
