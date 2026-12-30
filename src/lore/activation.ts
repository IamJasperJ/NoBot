import type { BookActivation } from '../../shared/prompt-channel.ts'
import { countText, estimateBytes } from '../prompt/budget.ts'
import type { TokenMeter } from '../prompt/token-counter.ts'
import { finish } from '../prompt/work.ts'
import { chooseGroups, groupNames } from './groups.ts'
import { LoreIndex } from './keyword-index.ts'
import { LoreMatcher, type ScanFields } from './match.ts'
import { type LoreSettings, loreBudget, loreSettings } from './settings.ts'
import type { LoreEntry } from './store.ts'

export interface Candidate {
  publicReference?: BookActivation
  key: string
  entry: LoreEntry
  bookBudget?: Readonly<{ id: string; tokens: number }>
  source: 'chat' | 'persona' | 'character' | 'world'
}
interface Scan {
  recent: string[]
  settings: LoreSettings
  maxContext: number
  meter?: TokenMeter
  expand: (text: string) => string
  evaluate?: (candidate: Candidate, body: string) => { text: string; accept?: () => void }
  turn: number
  previous: Map<string, number>
  trigger: string
  fields?: ScanFields
  random?: () => number
  vectors?: (entries: readonly Candidate[], recent: readonly string[]) => ReadonlySet<string>
}
export interface Activated extends Candidate {
  text: string
  reason: 'sticky' | 'keyword' | 'constant' | 'recursive' | 'vector'
  timed: boolean
}

function sourceRank(source: Candidate['source'], strategy: LoreSettings['characterStrategy']) {
  if (source === 'chat') return 0
  if (source === 'persona') return 1
  if (strategy === 'evenly') return 2
  return (source === 'character') === (strategy === 'characterFirst') ? 2 : 3
}

function decorated(content: string) {
  let force = false
  let suppress = false
  let fallback = false
  const lines = content.split('\n')
  let i = 0
  for (; i < lines.length && lines[i]!.startsWith('@@'); i++) {
    let directive = lines[i]!.trim()
    if (directive.startsWith('@@@')) {
      if (!fallback) continue
      directive = directive.slice(1)
    }
    if (directive === '@@activate') force = true
    else if (directive === '@@dont_activate') suppress = true
    else {
      fallback = true
      continue
    }
    fallback = false
  }
  return { force, suppress: !force && suppress, text: lines.slice(i).join('\n') }
}

// SillyTavern allocates the budget in priority order, then prepends entries at each position.
// Reverse ties as well to preserve the resulting prompt order.
export function insertionOrder(items: Activated[]) {
  return items
    .slice()
    .reverse()
    .sort((a, b) => (a.entry.insertionOrder ?? a.entry.priority) - (b.entry.insertionOrder ?? b.entry.priority))
}

type Pass = 'initial' | 'recursive' | 'minimum'

// Only scan entries visible to the current speaker.
// Track activation, probability, and budget by entry so identical text can trigger independently.
export function activateLore(input: Candidate[], scan: Scan) {
  return finish(activationSteps(input, scan))
}

export function* activationSteps(input: Candidate[], scan: Scan) {
  const settings = scan.settings
  const random = scan.random ?? Math.random
  const budget = loreBudget(settings, scan.maxContext)
  const accepted: Activated[] = []
  const excluded: { key: string; reason: string }[] = []
  const sticky = new Set<Candidate>()
  const done = new Set<Candidate>()
  const occupied = new Set<string>()
  const levels = new Set<number>()
  const directives = new Map<Candidate, ReturnType<typeof decorated>>()
  const candidates: Candidate[] = []
  for (const candidate of input) {
    const { key, entry } = candidate
    if (!entry.enabled) continue
    if (entry.triggers.length && !entry.triggers.includes(scan.trigger)) {
      excluded.push({ key, reason: 'trigger' })
      continue
    }
    const age = scan.turn - (scan.previous.get(key) ?? -Infinity)
    if (scan.turn < entry.delay) {
      excluded.push({ key, reason: 'delay' })
      continue
    }
    if (age > 0 && age < entry.sticky) sticky.add(candidate)
    else if (age > 0 && age < entry.sticky + entry.cooldown) {
      excluded.push({ key, reason: 'cooldown' })
      continue
    }
    if (entry.content.startsWith('@@')) {
      const directive = decorated(entry.content)
      if (directive.suppress) continue
      directives.set(candidate, directive)
    }
    if (entry.delayUntilRecursion) levels.add(entry.delayUntilRecursion)
    candidates.push(candidate)
  }
  const priority = (a: Candidate, b: Candidate) =>
    Number(sticky.has(b)) - Number(sticky.has(a)) ||
    sourceRank(a.source, settings.characterStrategy) - sourceRank(b.source, settings.characterStrategy) ||
    b.entry.priority - a.entry.priority
  candidates.sort(priority)
  const vectorHits = scan.vectors?.(candidates, scan.recent)
  const matcher = new LoreMatcher(scan.recent, scan.fields ?? {}, settings, scan.expand)
  const delayed = [...levels].sort((a, b) => a - b)
  let level = 0
  let depth = settings.scanDepth
  let state: Pass = 'initial'
  let passes = 0,
    startedAt = 0
  let lastPass: Pass = 'initial'
  let additions = ''
  let priorBytes = 0
  let priorTokens = 0
  const remaining = new Map<string, number>()
  let overflow = false
  let index: LoreIndex | undefined
  let delta: string | undefined
  let minimumDepth = 0
  let recursiveDepth = 0
  // SillyTavern checks the current depth before extending the scan, so equality allows one more step.
  const maxDepth = Math.min(
    1000,
    scan.recent.length,
    settings.minActivationDepth ? settings.minActivationDepth + 1 : Infinity,
  )
  for (let pass = 0; !settings.recursion || pass < settings.recursion; pass++) {
    passes++
    startedAt = accepted.length
    lastPass = state
    yield
    const matches: Candidate[] = []
    matcher.begin(depth, state === 'minimum' ? '' : additions)
    let pool = candidates
    if (delta !== undefined) {
      index ??= new LoreIndex(candidates, done)
      pool = index.affected(delta)
    }
    let checked = 0
    for (const candidate of pool) {
      if (++checked % 32 === 0) yield
      if (done.has(candidate)) continue
      const { entry, key } = candidate
      if (!sticky.has(candidate)) {
        if (state === 'recursive') {
          if ((settings.recursive && entry.excludeRecursion) || entry.delayUntilRecursion > (delayed[level] ?? 0))
            continue
        } else if (entry.delayUntilRecursion) continue
        if (!entry.constant && !directives.get(candidate)?.force && !vectorHits?.has(key)) {
          const score = matcher.match(entry)
          if (score < 0) {
            excluded.push({ key, reason: 'regexTimeout' })
            done.add(candidate)
          }
          if (score <= 0) continue
        }
      }
      matches.push(candidate)
    }
    const dropped = chooseGroups(matches, occupied, sticky, matcher, settings.useGroupScoring, random)
    // Resolve equal-priority initializers first, after group selection. Never scan the entire book for macros.
    if (scan.evaluate) {
      const writers = new Set(matches.filter((c) => !dropped.has(c) && /\{\{\s*setvar(?:\s|:)/i.test(c.entry.content)))
      if (writers.size) matches.sort((a, b) => priority(a, b) || Number(writers.has(b)) - Number(writers.has(a)))
    }
    const next: string[] = []
    const priorCost = priorTokens + estimateBytes(priorBytes)
    let currentBytes = 0
    let currentTokens = 0
    for (const candidate of matches) {
      const { key, entry } = candidate
      if (dropped.has(candidate)) continue
      done.add(candidate)
      const held = sticky.has(candidate)
      if (overflow && !entry.ignoreBudget) {
        excluded.push({ key, reason: 'loreBudget' })
        continue
      }
      if (!held && entry.probability < 100 && (entry.probability === 0 || random() * 100 > entry.probability)) {
        excluded.push({ key, reason: 'probability' })
        continue
      }
      const directive = directives.get(candidate)
      const body = directive?.text ?? entry.content
      const evaluated = scan.evaluate?.(candidate, body)
      const text = evaluated?.text ?? scan.expand(body)
      if (!text && !evaluated?.accept) continue
      const limit = candidate.bookBudget
      if (limit && !entry.ignoreBudget) {
        const left = remaining.get(limit.id) ?? limit.tokens
        const size = yield* countText(text, scan.meter)
        if (size > left) {
          excluded.push({ key, reason: 'cardBudget' })
          continue
        }
        remaining.set(limit.id, left - size)
      }
      // Count each line once. Round only the unmeasured bytes at the batch boundary.
      const measured = !text ? 0 : scan.meter ? yield* scan.meter.count(`${text}\n`) : undefined
      const bytes = measured === undefined ? Buffer.byteLength(text) + 1 : 0
      currentBytes += bytes
      currentTokens += measured ?? 0
      if (!entry.ignoreBudget && priorCost + currentTokens + estimateBytes(currentBytes) >= budget) {
        overflow = true
        excluded.push({ key, reason: 'loreBudget' })
        continue
      }
      evaluated?.accept?.()
      accepted.push({
        ...candidate,
        text,
        reason: held
          ? 'sticky'
          : entry.constant || directive?.force
            ? 'constant'
            : vectorHits?.has(key)
              ? 'vector'
              : state === 'recursive'
                ? 'recursive'
                : 'keyword',
        timed: !held && Boolean(entry.sticky || entry.cooldown),
      })
      if (entry.group) for (const name of groupNames(candidate)) occupied.add(name)
      if (text && !entry.preventRecursion) {
        next.push(text)
        priorBytes += bytes
        priorTokens += measured ?? 0
      }
    }
    if (overflow || done.size === candidates.length) break
    const last: Pass = state
    if (state === 'minimum') minimumDepth = depth
    if (state === 'recursive') recursiveDepth = depth
    const recurse = settings.recursive && (next.length || (state === 'minimum' && additions))
    if (recurse) state = 'recursive'
    else if (accepted.length < settings.minActivations && depth < maxDepth) {
      state = 'minimum'
      depth++
    } else if (level + 1 < delayed.length) {
      level++
      state = 'recursive'
    } else break
    const text = next.join('\n')
    delta = undefined
    if (last === state && state === 'recursive' && text) delta = text
    // Minimum activation scans can alternate with recursion. Track each window independently.
    if (state === 'minimum' && minimumDepth === depth - 1 && minimumDepth > 0) delta = scan.recent.at(-depth)
    if (state === 'recursive' && recursiveDepth === depth - 1 && recursiveDepth > 0 && !text)
      delta = scan.recent.at(-depth)
    if (text) {
      additions += (additions ? '\n\x01' : '') + text
    }
  }
  return { accepted, excluded, summary: { passes, startedAt, lastPass, budget, overflow } }
}

// Standalone previews count characters. Model requests use the context budget.
export function matchLore(entries: LoreEntry[], recent: string, budget = 4800) {
  const input = entries.map((entry, i) => ({ entry, key: String(i), source: 'world' as const }))
  const result = activateLore(input, {
    recent: [recent],
    settings: loreSettings.parse({}),
    maxContext: Number.MAX_SAFE_INTEGER,
    trigger: 'normal',
    expand: (s) => s,
    turn: 1,
    previous: new Map(),
  })
  const selected: string[] = []
  for (const item of result.accepted) {
    if (item.text.length > budget) break
    selected.push(item.text)
    budget -= item.text.length
  }
  return selected
}
