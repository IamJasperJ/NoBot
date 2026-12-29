import { externalFilter, type FilterItem, filterKey } from '../../shared/lorebook.ts'
import type { BookMeta, BookReport, BookSource } from './book-format.ts'
import { sourceUid } from './book-identity.ts'
import { patternFor } from './match.ts'
import { type LoreEntry, logics, mappingIndex, positions, restricted, roles } from './store.ts'

// 只有原始规则依然精确匹配当前可见性时，才能安全地还原原始名称。
function portableFilters({ entry, original }: BookSource, bindings: ReadonlyMap<string, string>) {
  if (entry.personaId || entry.characterIds.length) return
  const rules = original ? externalFilter(original) : []
  const current = entry.visibility ?? []
  if (!rules || rules.length !== current.length) return
  if (
    rules.every((rule, i) => {
      const local = current[i]!
      return (
        local.type === rule.type &&
        local.state === rule.state &&
        bindings.get(filterKey(rule.type, rule.name)) === local.name
      )
    })
  )
    return rules
}

// World Info 对每个关键词单独识别 /表达式/flags，不支持 V3 的整条正则标记。
function keywords(entry: LoreEntry, report: BookReport) {
  if (entry.useRegex === undefined) return entry.keys
  if (!entry.useRegex) return entry.keys.some(patternFor) || entry.secondary.some(patternFor) ? undefined : entry.keys
  const keys: string[] = []
  for (const key of entry.keys) {
    if (patternFor(key)) keys.push(key)
    else {
      if (key.startsWith('/') || key.includes('{{') || key.includes('<')) return
      try {
        const pattern = new RegExp(key, entry.caseSensitive ? '' : 'i').toString()
        if (pattern.length > 2048 || !patternFor(pattern)) return
        keys.push(pattern)
        if (entry.caseSensitive == null) report.notices.add('regexCase')
      } catch {
        return
      }
    }
  }
  return keys
}

function worldEntry(
  { entry: e, original }: BookSource,
  key: string[],
  characterFilter: FilterItem[],
  displayIndex: number,
) {
  const useProbability = original?.useProbability !== false || e.probability !== 100
  return {
    comment: e.title,
    content: e.content,
    displayIndex: typeof original?.displayIndex === 'number' ? original.displayIndex : displayIndex,
    addMemo: original?.addMemo === true,
    automationId: typeof original?.automationId === 'string' ? original.automationId : '',
    disable: !e.enabled,
    key,
    keysecondary: e.useRegex ? [] : e.secondary,
    selective: !e.useRegex && (e.secondary.length > 0 || original?.selective !== false),
    selectiveLogic: logics.indexOf(e.logic),
    constant: e.constant,
    vectorized: e.vectorized,
    order: e.insertionOrder ?? e.priority,
    ...(e.insertionOrder !== undefined && e.priority !== e.insertionOrder && { priority: e.priority }),
    position: positions.indexOf(e.position),
    role: roles.indexOf(e.role),
    depth: e.depth,
    scanDepth: e.scanDepth ?? null,
    caseSensitive: e.caseSensitive ?? null,
    matchWholeWords: e.matchWholeWords ?? null,
    group: e.group,
    groupOverride: e.groupOverride,
    groupWeight: e.groupWeight,
    useGroupScoring: e.useGroupScoring ?? null,
    probability: !useProbability && typeof original?.probability === 'number' ? original.probability : e.probability,
    useProbability,
    ignoreBudget: e.ignoreBudget,
    excludeRecursion: e.excludeRecursion,
    preventRecursion: e.preventRecursion,
    delayUntilRecursion: e.delayUntilRecursion,
    sticky: e.sticky || null,
    cooldown: e.cooldown || null,
    delay: e.delay || null,
    outletName: e.outletName,
    matchPersonaDescription: e.matchPersonaDescription,
    matchCharacterDescription: e.matchCharacterDescription,
    matchCharacterPersonality: e.matchCharacterPersonality,
    matchCharacterDepthPrompt: e.matchCharacterDepthPrompt,
    matchScenario: e.matchScenario,
    matchCreatorNotes: e.matchCreatorNotes,
    triggers: e.triggers,
    characterFilter,
  }
}
type Entry = ReturnType<typeof worldEntry> & { uid: number }

export function encodeWorldInfo(meta: BookMeta, sources: Iterable<BookSource>, report: BookReport) {
  const blocked = restricted(meta)
  const bindings = mappingIndex(meta.bindings ?? [])
  const entries: Record<number, Entry> = {}
  const allocate: Entry[] = []
  if (meta.token_budget !== undefined) report.notices.add('budget')
  let index = 0
  for (const source of sources) {
    const { entry, original } = source
    const filters = blocked ? undefined : portableFilters(source, bindings)
    const key = filters && keywords(entry, report)
    if (!filters || !key) {
      report.issues.push({ index: index++, title: entry.title, reason: filters ? 'regex' : 'visibility' })
      continue
    }
    if (filters.length) report.notices.add('filters')
    if (entry.insertionOrder !== undefined && entry.insertionOrder !== entry.priority) report.notices.add('order')
    const id = original?.uid ?? original?.id
    const originalUid = sourceUid(id)
    const uid = source.uid ?? originalUid
    if (id !== undefined && source.uid !== undefined && originalUid !== source.uid) report.notices.add('uid')
    const data = { uid: 0, ...worldEntry(source, key, filters, index++) }
    if (uid !== undefined && !Object.hasOwn(entries, uid)) {
      data.uid = uid
      entries[uid] = data
    } else {
      if (id !== undefined) report.notices.add('uid')
      allocate.push(data)
    }
  }
  // 先保留所有可用源 UID，再线性填补空位，避免新条目占用后续条目的原编号。
  let next = 0
  for (const item of allocate) {
    while (Object.hasOwn(entries, next)) next++
    item.uid = next
    entries[next++] = item
  }
  return { name: meta.name, description: meta.description, entries }
}
