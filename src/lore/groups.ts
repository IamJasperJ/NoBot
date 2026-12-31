import type { Candidate } from './activation.ts'
import type { LoreMatcher } from './match.ts'

export function groupNames(candidate: Candidate) {
  return candidate.entry.group
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
}

// An entry can belong to several inclusion groups. Check sticky effects and occupied groups first,
// then select by match score, priority override, and weight.
export function* chooseGroups(
  candidates: Candidate[],
  occupied: Set<string>,
  sticky: Set<Candidate>,
  matcher: LoreMatcher,
  useGroupScoring: boolean,
  random: () => number,
) {
  const groups = new Map<string, Candidate[]>()
  for (const item of candidates) {
    if (!item.entry.group) continue
    for (const name of new Set(groupNames(item))) {
      const entries = groups.get(name) ?? []
      entries.push(item)
      groups.set(name, entries)
    }
  }
  const dropped = new Set<Candidate>()
  for (const [name, entries] of groups) {
    const group = entries.filter((item) => !dropped.has(item))
    if (occupied.has(name)) {
      for (const item of group) dropped.add(item)
      continue
    }
    if (group.length <= 1) continue
    if (group.some((item) => sticky.has(item))) {
      for (const item of group) if (!sticky.has(item)) dropped.add(item)
      continue
    }
    if (group.some((item) => item.entry.useGroupScoring ?? useGroupScoring)) {
      const scores: number[] = []
      for (const item of group) scores.push(yield* matcher.match(item.entry, true))
      const best = scores.reduce((n, score) => Math.max(n, score), 0)
      for (const [i, item] of group.entries())
        if ((item.entry.useGroupScoring ?? useGroupScoring) && scores[i]! < best) dropped.add(item)
    }
    const eligible = group.filter((item) => !dropped.has(item))
    if (eligible.length <= 1) continue
    let winner: Candidate | undefined
    for (const item of eligible) {
      if (!item.entry.groupOverride) continue
      if (
        !winner ||
        (item.entry.insertionOrder ?? item.entry.priority) > (winner.entry.insertionOrder ?? winner.entry.priority)
      )
        winner = item
    }
    if (!winner) {
      let roll = random() * eligible.reduce((sum, c) => sum + c.entry.groupWeight, 0)
      for (const item of eligible) {
        roll -= item.entry.groupWeight
        if (roll <= 0) {
          winner = item
          break
        }
      }
    }
    for (const item of eligible) if (item !== winner) dropped.add(item)
  }
  return dropped
}
