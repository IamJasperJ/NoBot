import { regexOrder } from '../../../shared/regex-order.ts'
import { equal } from './utilities.js'

const resources = { global: 'globalRegex', character: 'characterRegex', preset: 'regex' }
const scopesInOrder = regexOrder.filter((s) => s !== 'chat').map((s) => (s === 'card' ? 'character' : s))
function external(rule) {
  const has = (code, source) => rule.placements?.includes(code) ?? rule.sources.includes(source)
  return {
    id: rule.id ?? String(rule.index),
    script_name: rule.name,
    enabled: rule.enabled,
    find_regex: rule.pattern,
    replace_string: rule.replacement,
    source: {
      user_input: has(1, 'user'),
      ai_output: has(2, 'assistant'),
      slash_command: has(3, 'command'),
      world_info: has(5, 'world'),
      reasoning: has(6, 'reasoning'),
    },
    destination: rule.destination ?? { display: rule.scope !== 'context', prompt: rule.scope !== 'display' },
    trim_strings: rule.trimStrings ?? [],
    run_on_edit: rule.runOnEdit ?? false,
    min_depth: rule.minDepth,
    max_depth: rule.maxDepth,
    ...(rule.substituteRegex !== undefined && { substitute_regex: rule.substituteRegex }),
  }
}

export function regexApi({ read, write, can }) {
  function select(type, name) {
    if (!Object.hasOwn(resources, type)) throw Error('Unsupported regex scope')
    const key = resources[type]
    const state = read(key)
    if (type === 'global') return { key, state, rules: state.rules }
    let source
    if (type === 'preset') {
      source = state.preset
      if (name && name !== 'in_use' && name !== source?.name) throw Error('Only the selected preset is accessible')
    } else {
      const cards = state.cards
      const matches =
        !name || name === 'current'
          ? cards
          : cards.filter((c) => c.characterId === name || c.name === name || `${c.name}.png` === name)
      if (matches.length > 1) throw Error('Select a single character by ID')
      if (!matches.length && name && name !== 'current') throw Error('Character is not in this chat')
      source = matches[0]
    }
    return { key, state, source, rules: source?.rules.map(external) ?? [] }
  }
  function getTavernRegexes(options = {}) {
    const type = options.type ?? options.scope ?? 'all'
    const enabled = options.enable_state ?? 'all'
    if (!['all', 'enabled', 'disabled'].includes(enabled)) throw Error('Invalid regex filter')
    const all = type === 'all'
    const scopes = all ? scopesInOrder.filter((scope) => can(`${resources[scope]}.read`)) : [type]
    const rows = scopes.flatMap((scope) => {
      if (all && scope === 'character' && !options.name) {
        return read(resources.character).cards.flatMap((card) =>
          card.rules.map((rule) => ({ ...external(rule), scope, characterId: card.characterId })),
        )
      }
      return select(scope, options.name).rules.map((rule) => (all || !options.type ? { ...rule, scope } : rule))
    })
    return structuredClone(rows.filter((r) => enabled === 'all' || r.enabled === (enabled === 'enabled')))
  }
  function target(options) {
    if (options?.enable_state && options.enable_state !== 'all') throw Error('Cannot replace a filtered rule list')
    return select(options?.type ?? options?.scope, options?.name)
  }
  async function replaceTavernRegexes(next, options) {
    const { key, state, source, rules } = target(options)
    if (!Array.isArray(next)) throw Error('Invalid regex list')
    if (!options.type)
      next = next.map(({ scope, ...r }) => {
        if (scope !== undefined && scope !== options.scope) throw Error('Incorrect regex scope')
        return r
      })
    if (equal(rules, next)) return
    const { revision } = state
    if (key === 'globalRegex') {
      await write(key, { revision, rules: next })
      return
    }
    if (
      !source ||
      rules.length !== next.length ||
      !next.every((r, i) => typeof r.enabled === 'boolean' && equal({ ...r, enabled: rules[i].enabled }, rules[i]))
    )
      throw Error('Only rule switches are editable on attached sources')
    await write(key, {
      revision,
      id: source.presetId ?? source.characterId,
      fingerprint: source.fingerprint,
      enabled: next.flatMap((r, i) => (r.enabled ? [i] : [])),
    })
  }
  return {
    getTavernRegexes,
    replaceTavernRegexes,
    isCharacterTavernRegexesEnabled: () => select('character').rules.some((r) => r.enabled),
    async updateTavernRegexesWith(updater, options) {
      const { key, state } = target(options)
      const next = await updater(getTavernRegexes(options))
      if (state !== read(key)) throw Error('Regex selection changed during update')
      await replaceTavernRegexes(next, options)
      return getTavernRegexes(options)
    },
  }
}
