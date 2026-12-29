import { checkRender, equal } from './utilities.js'
export function presetApi({ read: get, write }) {
  const settings = {
    contextWindow: 'max_context',
    maxTokens: 'max_completion_tokens',
    temperature: 'temperature',
    topP: 'top_p',
    frequencyPenalty: 'frequency_penalty',
    presencePenalty: 'presence_penalty',
    topK: 'top_k',
    minP: 'min_p',
    topA: 'top_a',
    seed: 'seed',
    repetitionPenalty: 'repetition_penalty',
  }
  const own = new Set([
    'authorsNote',
    'summary',
    'charDepth',
    'storyTime',
    'location',
    'worldDefinition',
    'groupMembers',
    'follow',
    'groupNudge',
    'continueNudge',
  ])

  function checkPreset(name) {
    const p = get('preset')
    if (name !== undefined && name !== 'in_use' && name !== p.name)
      throw Error('Only the selected preset is accessible')
    return p
  }
  function asPrompt(p, enabled) {
    return {
      id: p.identifier,
      name: p.name?.trim() || p.identifier,
      content: p.content,
      role: p.role,
      enabled,
      position: p.depth === null ? { type: 'relative' } : { type: 'in_chat', depth: p.depth, order: p.order },
      extra: {
        ...p.metadata,
        injection_trigger: p.triggers.map((t) => (t === 'ask' ? 'normal' : t)),
        ...(p.forbidOverrides && { forbid_overrides: true }),
      },
    }
  }
  function getPreset(name) {
    const p = checkPreset(name)
    const defs = new Map(p.prompts.filter((d) => !own.has(d.identifier)).map((d) => [d.identifier, d]))
    const prompts = []
    for (const item of p.order) {
      const d = defs.get(item.identifier)
      if (!d) continue
      prompts.push(asPrompt(d, item.enabled))
      defs.delete(item.identifier)
    }
    const params = { should_stream: p.stream, squash_system_messages: p.squashSystemMessages }
    for (const [key, field] of Object.entries(settings))
      if (p.generation?.[key] !== undefined) params[field] = p.generation[key]
    return structuredClone({
      settings: params,
      prompts,
      prompts_unused: Array.from(defs.values(), (d) => asPrompt(d, false)),
      extensions: {},
    })
  }
  async function replacePreset(name, next, options) {
    checkRender(options)
    const p = checkPreset(name)
    const before = getPreset(name)
    if (p.builtin) throw Error('Built-in presets are read-only')
    const previous = new Map(before.prompts.map((d) => [d.id, d]))
    const order = next.prompts.map((d) => d.id)
    if (
      new Set(order).size !== order.length ||
      order.some((id) => !id || own.has(id)) ||
      !equal(next.prompts_unused, before.prompts_unused)
    )
      throw Error('Unsupported prompt membership change')
    const edits = [],
      insert = []
    for (const d of next.prompts) {
      const prev = previous.get(d.id) ?? {}
      if (equal(prev, d)) continue
      const patch = { identifier: d.id }
      for (const key of ['name', 'enabled', 'content', 'role']) if (prev[key] !== d[key]) patch[key] = d[key]
      if (!equal(prev.position, d.position)) {
        if (!['relative', 'in_chat'].includes(d.position?.type)) throw Error('Invalid position')
        patch.depth = d.position.type === 'relative' ? null : d.position.depth
        if (d.position.order !== undefined) patch.order = d.position.order
      }
      if (!equal(prev.extra, d.extra)) {
        const { injection_trigger = [], forbid_overrides = false, ...metadata } = d.extra ?? {}
        patch.triggers = injection_trigger.map((t) => (t === 'normal' ? 'ask' : t))
        patch.forbidOverrides = forbid_overrides
        patch.metadata = metadata
      }
      for (const key of Object.keys(d))
        if (
          !['id', 'name', 'enabled', 'content', 'role', 'position', 'extra'].includes(key) &&
          !equal(prev[key], d[key])
        )
          throw Error(`Unsupported prompt field: ${key}`)
      if (prev.id) edits.push(patch)
      else insert.push(patch)
    }
    const generation = {}
    const payload = { id: p.id, revision: p.revision, edits }
    if (!equal(order, Array.from(previous.keys()))) {
      const selected = new Set(order)
      payload.remove = Array.from(previous.keys()).filter((k) => !selected.has(k))
      payload.insert = insert
      // Keep native slots next to the same public anchor when the editor reorders its own blocks.
      const anchors = new Map()
      let tail = null
      for (const { identifier } of [...p.order].reverse()) {
        if (own.has(identifier)) anchors.set(tail, [identifier, ...(anchors.get(tail) ?? [])])
        else if (selected.has(identifier)) tail = identifier
      }
      payload.order = order.flatMap((id) => [...(anchors.get(id) ?? []), id]).concat(anchors.get(null) ?? [])
    }
    for (const [field, value] of Object.entries(next.settings ?? {})) {
      if (before.settings[field] === value) continue
      if (field === 'squash_system_messages') {
        payload.squashSystemMessages = value
        continue
      }
      if (field === 'should_stream') {
        payload.stream = value
        continue
      }
      const key = Object.keys(settings).find((k) => settings[k] === field)
      if (!key) throw Error(`Unsupported preset field: ${field}`)
      generation[key] = value
    }
    if (Object.keys(generation).length) payload.generation = generation
    if (!equal(next.extensions, before.extensions)) throw Error('Use the dedicated regex API for rule changes')
    if (
      edits.length ||
      payload.order ||
      payload.generation ||
      payload.stream !== undefined ||
      payload.squashSystemMessages !== undefined
    )
      await write('preset', payload)
  }

  function getTavernRegexes(options = {}) {
    const { preset } = get('regex')
    const type = options.type ?? options.scope ?? 'preset'
    if (!['preset', 'all'].includes(type)) throw Error('Only preset regexes are accessible')
    if (options.name && options.name !== 'in_use') checkPreset(options.name)
    if (!preset) return []
    return preset.rules.map((r) => ({
      id: r.id ?? String(r.index),
      script_name: r.name,
      enabled: r.enabled,
      find_regex: r.pattern,
      replace_string: r.replacement,
      source: {
        user_input: r.sources.includes('user'),
        ai_output: r.sources.includes('assistant'),
        slash_command: r.sources.includes('command'),
        world_info: r.sources.includes('world'),
        reasoning: r.sources.includes('reasoning'),
      },
      destination: { display: r.scope !== 'context', prompt: r.scope !== 'display' },
      trim_strings: r.trimStrings ?? [],
      run_on_edit: r.runOnEdit ?? false,
      min_depth: r.minDepth,
      max_depth: r.maxDepth,
    }))
  }
  async function replaceTavernRegexes(next, options = {}) {
    const { preset, revision } = get('regex')
    const previous = getTavernRegexes(options)
    if (
      !preset ||
      previous.length !== next.length ||
      !next.every((r, i) => equal({ ...r, enabled: previous[i].enabled }, previous[i]))
    )
      throw Error('Only existing preset rule toggles can be changed')
    if (equal(previous, next)) return
    await write('regex', {
      id: preset.presetId,
      fingerprint: preset.fingerprint,
      revision,
      enabled: next.flatMap((r, i) => (r.enabled ? [i] : [])),
    })
  }

  const system = new Set(['main', 'nsfw', 'jailbreak', 'enhanceDefinitions'])
  const markers = new Set([
    'worldInfoBefore',
    'personaDescription',
    'charDescription',
    'charPersonality',
    'scenario',
    'worldInfoAfter',
    'dialogueExamples',
    'chatHistory',
  ])
  async function updatePresetWith(name, updater, options) {
    const p = checkPreset(name)
    const next = await updater(getPreset(name))
    if (p !== get('preset')) throw Error('Preset changed during update')
    await replacePreset(name, next, options)
    return getPreset(name)
  }
  return {
    getPreset,
    replacePreset,
    updatePresetWith,
    getLoadedPresetName: () => get('preset').name,
    getPresetNames: () => [get('preset').name],
    setPreset: (name, patch, options) =>
      updatePresetWith(
        name,
        (p) => ({
          ...p,
          ...patch,
          settings: { ...p.settings, ...patch.settings },
          extensions: { ...p.extensions, ...patch.extensions },
        }),
        options,
      ),
    isPresetSystemPrompt: (p) => system.has(p.id),
    isPresetPlaceholderPrompt: (p) => markers.has(p.id),
    isPresetNormalPrompt: (p) => !system.has(p.id) && !markers.has(p.id),
    getTavernRegexes,
    replaceTavernRegexes,
    async updateTavernRegexesWith(updater, options) {
      const source = get('regex')
      const next = await updater(getTavernRegexes(options))
      if (source !== get('regex')) throw Error('Regex selection changed during update')
      await replaceTavernRegexes(next, options)
      return getTavernRegexes(options)
    },
  }
}
