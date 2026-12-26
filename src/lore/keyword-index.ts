import type { Candidate } from './activation.ts'

// On repeated scans, a literal match can change only if new text contains a primary or secondary key.
// Use suffixes of up to four characters to shortlist candidates, then check the full buffer.
export class LoreIndex {
  private readonly suffixes = new Map<number, Map<string, number[]>>()
  private readonly always: number[] = []
  private readonly candidates: Candidate[]

  constructor(candidates: Candidate[], done: Set<Candidate>) {
    this.candidates = candidates
    for (const [i, item] of candidates.entries()) {
      if (done.has(item)) continue
      const e = item.entry
      const keys = [...e.keys, ...e.secondary]
      // Group members can compete again and delayed entries may become eligible later.
      // Regexes, macros, and matches across messages also require a full scan.
      if (
        e.useRegex ||
        e.group ||
        e.delayUntilRecursion ||
        keys.some((k) => k.startsWith('/') || k.includes('{{') || k.includes('<') || k.includes('\x01'))
      ) {
        this.always.push(i)
        continue
      }
      for (const key of keys) {
        const suffix = key.toLowerCase().slice(-4)
        let index = this.suffixes.get(suffix.length)
        if (!index) {
          index = new Map()
          this.suffixes.set(suffix.length, index)
        }
        const ids = index.get(suffix) ?? []
        ids.push(i)
        index.set(suffix, ids)
      }
    }
  }

  affected(delta: string) {
    if (delta.length > 32000) return this.candidates
    const found = new Set(this.always)
    const text = delta.toLowerCase()
    for (const [length, index] of this.suffixes) {
      // For small indexes, native substring search costs less than slicing a long message at every offset.
      if (index.size < 32) {
        for (const [suffix, ids] of index) if (text.includes(suffix)) for (const id of ids) found.add(id)
        continue
      }
      for (let i = 0; i <= text.length - length; i++) {
        const ids = index.get(text.slice(i, i + length))
        if (ids) for (const id of ids) found.add(id)
      }
    }
    return [...found].sort((a, b) => a - b).map((i) => this.candidates[i]!)
  }
}
