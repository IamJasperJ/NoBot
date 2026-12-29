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

// A missing trigram rules out a literal. Collisions only cost an extra exact match.
// Use the same UTF-16 units as String.indexOf, after the caller's case conversion.
function trigram(text: string, at: number) {
  return ((text.charCodeAt(at) * 31 + text.charCodeAt(at + 1)) * 31 + text.charCodeAt(at + 2)) & 0xffff
}

export class LiteralIndex {
  private readonly text: string
  private lookups = 0
  private bits?: Uint32Array
  private readonly words = new Map<string, boolean>()
  private readonly substrings = new Map<string, boolean>()

  constructor(text: string) {
    this.text = text
  }

  private possible(term: string) {
    // Amortize the 8 KiB filter only when many keys share a long scan buffer.
    if (term.length < 3 || this.text.length < 1024 || ++this.lookups < 32) return true
    if (!this.bits) {
      const bits = new Uint32Array(2048)
      for (let i = 0; i < this.text.length - 2; i++) {
        const hash = trigram(this.text, i)
        bits[hash >>> 5]! |= 1 << (hash & 31)
      }
      this.bits = bits
    }
    for (let i = 0; i < term.length - 2; i++) {
      const hash = trigram(term, i)
      if (!(this.bits[hash >>> 5]! & (1 << (hash & 31)))) return false
    }
    return true
  }

  matches(term: string, whole: boolean) {
    if (!this.possible(term)) return false
    const word = whole && !/\s/.test(term)
    const results = word ? this.words : this.substrings
    const cached = results.get(term)
    if (cached !== undefined) return cached
    const hit = word ? this.hasWord(term) : this.text.includes(term)
    if (this.text.length >= 1024 && results.size < 1024 && term.length <= 128) results.set(term, hit)
    return hit
  }

  private hasWord(term: string) {
    let at = this.text.indexOf(term)
    while (at !== -1) {
      if (!/\w/.test(this.text[at - 1] ?? '') && !/\w/.test(this.text[at + term.length] ?? '')) return true
      at = this.text.indexOf(term, at + 1)
    }
    return false
  }
}
