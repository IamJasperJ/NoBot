import { z } from 'zod'
import type { Candidate } from './activation.ts'

type Embed = (text: string) => readonly number[] | Float32Array
const options = z.strictObject({
  allEntries: z.boolean().default(false),
  threshold: z.number().min(-1).max(1).default(0.25),
  limit: z.number().int().nonnegative().default(5),
  queryDepth: z.number().int().positive().default(2),
})

// Each optional index uses one local embedding model. Cache only entry vectors, never chat queries or hits.
export class LoreVectorIndex {
  private readonly embed: Embed
  private readonly settings: z.output<typeof options>
  private readonly cache = new Map<string, Float64Array>()
  private bytes = 0

  constructor(embed: Embed, settings: z.input<typeof options> = {}) {
    this.embed = embed
    this.settings = options.parse(settings)
  }

  private normalize(text: string) {
    try {
      const vector = this.embed(text)
      let sum = 0
      for (const value of vector) sum += value * value
      if (!sum || !Number.isFinite(sum)) return
      const length = Math.sqrt(sum)
      return Float64Array.from(vector, (value) => value / length)
    } catch {
      // Keyword matching remains available if the local model fails.
      return
    }
  }

  private document(text: string) {
    const cached = this.cache.get(text)
    if (cached) {
      this.cache.delete(text)
      this.cache.set(text, cached)
      return cached
    }
    const vector = this.normalize(text)
    if (!vector) return
    this.cache.set(text, vector)
    this.bytes += vector.byteLength + 2 * text.length
    // Evict the least recently used entries to bound both the count and the combined text and vector size.
    while (this.cache.size > 2048 || this.bytes > 16 * 1024 * 1024) {
      const [key, value] = this.cache.entries().next().value!
      this.cache.delete(key)
      this.bytes -= value.byteLength + 2 * key.length
    }
    return vector
  }

  hits(candidates: readonly Candidate[], recent: readonly string[]): ReadonlySet<string> {
    const { allEntries, threshold, limit, queryDepth } = this.settings
    if (!limit) return new Set()
    const visible = candidates.filter(({ entry }) => entry.enabled && (allEntries || entry.vectorized))
    if (!visible.length) return new Set()
    const text = recent.slice(-queryDepth).join('\n').trim()
    const query = text && this.normalize(text)
    if (!query) return new Set()
    const matches: { key: string; score: number }[] = []
    // Rank visible entries only so private matches cannot displace results available to this speaker.
    for (const { key, entry } of visible) {
      const vector = this.document(entry.content)
      if (!vector || query.length !== vector.length) continue
      let score = 0
      for (let i = 0; i < query.length; i++) score += query[i]! * vector[i]!
      // Rounding can make the cosine of parallel vectors slightly less than one.
      if (score + 1e-12 >= threshold) matches.push({ key, score })
    }
    matches.sort((a, b) => b.score - a.score)
    return new Set(matches.slice(0, limit).map((item) => item.key))
  }
}
