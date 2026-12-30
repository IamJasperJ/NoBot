export function injectionApi(ctx, host) {
  let active = new Map()
  let revision = 0
  let detach

  async function collect(_, { revision: chatRevision }) {
    await ctx.synchronize(chatRevision)
    const receipt = revision
    const prompts = []
    for (const { prompt, filter } of Array.from(active.values())) {
      const enabled = filter ? await filter() : true
      if (typeof enabled !== 'boolean') throw TypeError('A prompt filter must return a boolean')
      if (enabled) prompts.push(prompt)
    }
    if (revision !== receipt) throw Error('Prompt injections changed during preparation')
    return { prompts, receipt }
  }

  function remove(match) {
    let changed = false
    for (const [id, item] of active) {
      if (!match(id, item)) continue
      active.delete(id)
      changed = true
    }
    if (changed) revision++
    if (!active.size && detach) {
      detach()
      detach = undefined
    }
  }

  // Only consume accepted versions. Previews and rejected prompts have no receipt.
  host.on('injections.accepted', ({ receipt, ids }) => {
    const accepted = new Set(ids)
    remove((id, item) => item.once && item.version <= receipt && accepted.has(id))
  })

  function authorize() {
    if (!ctx.can('prompt.inject')) throw Error('Permission denied: prompt.inject')
  }

  function injectPrompts(prompts, { once = false } = {}) {
    authorize()
    if (!Array.isArray(prompts) || typeof once !== 'boolean') throw TypeError('Invalid prompt injection options')
    const staged = new Map(active)
    const version = revision + 1
    for (const entry of prompts) {
      const { id, position = 'in_chat', depth = 0, role = 'system', content = '', filter, should_scan = false } = entry
      if (
        typeof id !== 'string' ||
        !id.trim() ||
        id.length > 128 ||
        id !== id.trim() ||
        !['before', 'after', 'none', 'in_chat'].includes(position) ||
        !['system', 'assistant', 'user'].includes(role) ||
        !Number.isInteger(depth) ||
        depth < 0 ||
        depth > 500 ||
        typeof content !== 'string' ||
        content.length > 12000 ||
        typeof should_scan !== 'boolean' ||
        (filter != null && typeof filter !== 'function')
      )
        throw Error('Invalid prompt injection')
      staged.set(id, { prompt: { id, position, depth, role, content, should_scan }, once, version, filter })
    }
    if (staged.size > 64) throw Error('Too many prompt injections')
    active = staged
    revision = version
    if (active.size && !detach) detach = host.inject(collect)
    return { uninject: () => remove((_, item) => item.version === version) }
  }

  function uninjectPrompts(ids) {
    authorize()
    const selected = new Set(ids)
    remove((id) => selected.has(id))
  }
  function listPromptInjections() {
    authorize()
    return Array.from(active.values(), ({ prompt, once }) => ({ ...prompt, once }))
  }
  return { injectPrompts, uninjectPrompts, listPromptInjections }
}
