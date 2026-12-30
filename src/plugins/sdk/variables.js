import { equal as same } from './utilities.js'
export function variableApi(ctx) {
  const pending = new Map()
  const resources = new Map([
    ['chat', 'variables'],
    ['character', 'characterVariables'],
    ['global', 'global'],
    ['world', 'documents'],
    ['preset', 'documents'],
    ['message', 'documents'],
    ['script', 'storage'],
    ['extension', 'storage'],
  ])
  const forbidden = new Set(['__proto__', 'prototype', 'constructor'])
  const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
  function validate(value, depth = 0) {
    if (depth > 24) throw Error('Variable nesting limit exceeded')
    if (value === null || typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value)) return
    if (typeof value !== 'object') throw Error('Expected a JSON value')
    if (!Array.isArray(value) && ![Object.prototype, null].includes(Object.getPrototypeOf(value)))
      throw Error('Expected a JSON object')
    for (const [key, item] of Object.entries(value)) {
      if (forbidden.has(key)) throw Error('Invalid variable key')
      validate(item, depth + 1)
    }
  }
  function checked(value) {
    if (!object(value)) throw Error('Expected a variable table')
    validate(value)
    if (Object.keys(value).length > 256 || JSON.stringify(value).length > 64000) throw Error('Variable limit exceeded')
    for (const [key, item] of Object.entries(value)) {
      if (!/^[\p{L}\p{N}_.-]+$/u.test(key) || key.length > 64) throw Error('Invalid variable name')
      if (JSON.stringify(item).length > 4000) throw Error('Variable limit exceeded')
    }
    return structuredClone(value)
  }
  function target(option = { type: 'chat' }) {
    const scope = option.type
    const resource = resources.get(scope)
    if (!resource) throw Error('Unsupported variable scope')
    if (
      (scope === 'script' && option.script_id !== undefined && option.script_id !== ctx.pluginId) ||
      (scope === 'extension' && option.extension_id !== ctx.pluginId)
    )
      throw Error('Access to another plugin is not permitted')
    let id
    if (scope === 'message') {
      const { messages, total } = ctx.read('messages')
      const draft = ctx.draft()
      const size = draft?.length ?? total
      const index = option.message_id ?? 'latest'
      const floor = index === 'latest' ? size - 1 : index < 0 ? size + index : index
      if (!Number.isSafeInteger(floor) || floor < 0 || floor >= size) throw Error('Invalid message index')
      id = draft ? draft[floor]?.id : messages.find((m) => m.index === floor)?.id
      if (!id) throw Error('Message is outside the shared history window')
    }
    const key = id === undefined ? scope : `${scope}/${id}`
    function document() {
      const data = ctx.read(resource)
      if (scope === 'message') {
        if (!data.messages) throw Error('Missing message variable access')
        return data.messages[id] ?? { token: `${key}/0`, values: {} }
      }
      if (resource === 'documents' || resource === 'storage') return data[scope]
      if (data.values === null) throw Error('A single active character is required')
      return data
    }
    return { resource, key, document, scope, id }
  }
  function current(ref) {
    const doc = ref.document()
    return pending.get(ref.key)?.values ?? doc.values
  }
  function getVariables(option) {
    return structuredClone(current(target(option)))
  }

  // Keep synchronous reads consistent with queued writes. Resolve a document token only
  // after its predecessor commits, without rebasing a stale edit over someone else's changes.
  function commit(ref, value) {
    const { key, resource, scope, id, document } = ref
    if (!ctx.can(`${resource}.write`)) throw Error('Missing variable write access')
    const values = checked(value)
    const before = document()
    const prior = pending.get(key)
    const change = { values }
    const job = ctx.write(resource, () => {
      const latest = document()
      const expected = prior?.values ?? before.values
      if (
        latest.anchor !== before.anchor ||
        latest.actor !== before.actor ||
        (!prior && latest.token !== before.token) ||
        !same(latest.values, expected)
      )
        throw Error('Variable revision conflict')
      if (latest.token === undefined) return { values }
      const result = { token: latest.token, values }
      if (resource !== 'global') result.scope = scope
      if (id !== undefined) result.id = id
      return result
    })
    pending.set(key, change)
    function clear() {
      if (pending.get(key) === change) pending.delete(key)
    }
    // The session reports errors and stops dependent writes. Discard any local overlay in both cases.
    job.then(clear, clear)
  }
  function replaceVariables(variables, option) {
    commit(target(option), variables)
  }
  function updateVariablesWith(updater, option) {
    const ref = target(option)
    const revision = ctx.revision
    const original = current(ref)
    const result = updater(structuredClone(original))
    const apply = (next) => {
      if (revision !== ctx.revision || !same(current(ref), original)) throw Error('Variable revision conflict')
      commit(ref, next)
      return next
    }
    return typeof result?.then === 'function' ? Promise.resolve(result).then(apply) : apply(result)
  }
  // Arrays are replaced atomically. Only plain object keys participate in a recursive merge.
  function merge(left, right) {
    for (const [key, value] of Object.entries(right)) {
      if (Object.hasOwn(left, key) && object(left[key]) && object(value)) merge(left[key], value)
      else left[key] = value
    }
    return left
  }
  function insertOrAssignVariables(variables, option) {
    return updateVariablesWith((old) => merge(old, checked(variables)), option)
  }
  function insertVariables(variables, option) {
    return updateVariablesWith((old) => merge(checked(variables), old), option)
  }
  function splitPath(path, variables) {
    if (typeof path !== 'string' || !path || path.length > 1024 || forbidden.has(path))
      throw Error('Invalid variable path')
    if (Object.hasOwn(variables, path)) return [path]
    const keys = []
    const segment = /(?:^|\.)([^.[\]]+)|\[(?:(\d+)|"([^"]*)"|'([^']*)')\]/y
    while (segment.lastIndex < path.length) {
      const match = segment.exec(path)
      if (!match) throw Error('Invalid variable path')
      const key = match[1] ?? match[2] ?? match[3] ?? match[4]
      if (forbidden.has(key) || keys.length >= 24) throw Error('Invalid variable path')
      keys.push(key)
    }
    return keys
  }
  function getVariable(path, option) {
    const values = current(target(option))
    let value = values
    for (const key of splitPath(path, values)) {
      if (!value || typeof value !== 'object' || !Object.hasOwn(value, key)) return undefined
      value = value[key]
    }
    return structuredClone(value)
  }
  function setVariable(path, value, option) {
    validate(value)
    return updateVariablesWith((values) => {
      const keys = splitPath(path, values)
      let node = values
      for (const [i, key] of keys.entries()) {
        if (Array.isArray(node) && (!/^(0|[1-9]\d*)$/.test(key) || Number(key) > node.length))
          throw Error('Invalid array index')
        if (i === keys.length - 1) {
          node[key] = structuredClone(value)
          break
        }
        if (!Object.hasOwn(node, key)) node[key] = /^\d+$/.test(keys[i + 1]) ? [] : {}
        if (!node[key] || typeof node[key] !== 'object') throw Error('Invalid variable path')
        node = node[key]
      }
      return values
    }, option)
  }
  function deleteVariable(path, option) {
    const variables = getVariables(option)
    const keys = splitPath(path, variables)
    const last = keys.pop()
    let parent = variables
    for (const key of keys) parent = parent && Object.hasOwn(parent, key) ? parent[key] : undefined
    const found = !!parent && typeof parent === 'object' && Object.hasOwn(parent, last)
    if (found) {
      if (Array.isArray(parent)) {
        if (!/^\d+$/.test(last)) throw Error('Invalid array index')
        parent[Number(last)] = null
      } else delete parent[last]
      replaceVariables(variables, option)
    }
    return { variables, delete_occurred: found }
  }
  return {
    getVariables,
    getVariable,
    setVariable,
    replaceVariables,
    updateVariablesWith,
    insertOrAssignVariables,
    insertVariables,
    deleteVariable,
  }
}
