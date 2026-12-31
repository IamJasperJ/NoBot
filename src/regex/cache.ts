import { hash } from 'node:crypto'
import type { Rule } from './apply.ts'
import type { Line, Projected } from './execute.ts'

// Results belong to one open account. Charge cached expansions exactly as on a miss.
// A depth-sensitive result is stable until the message crosses a rule boundary.
export function projectionKey(rules: Rule[]) {
  const fingerprint = hash('sha256', JSON.stringify(rules), 'base64')
  const boundaries = new Set<number>()
  for (const rule of rules) {
    if (!('minDepth' in rule)) continue
    if (rule.minDepth != null) boundaries.add(rule.minDepth)
    if (rule.maxDepth != null) boundaries.add(rule.maxDepth + 1)
  }
  const sorted = [...boundaries].sort((a, b) => b - a)
  return (line: Line) => {
    const { depth } = line
    const bucket = depth === undefined ? null : (sorted.find((n) => depth >= n) ?? -1)
    return JSON.stringify([
      fingerprint,
      line.role,
      !!line.edited,
      line.speakerId,
      bucket,
      hash('sha256', Buffer.from(line.text, 'utf16le'), 'base64'),
    ])
  }
}

export class ProjectionCache {
  private values = new Map<string, Projected>()
  private size = 0

  get(key: string) {
    return this.values.get(key)
  }

  set(key: string, value: Projected) {
    if (value.error || value.text.length > 524288 || this.values.has(key)) return
    while (this.values.size >= 1024 || this.size + value.text.length > 524288) {
      const first = this.values.keys().next().value!
      this.size -= this.values.get(first)!.text.length
      this.values.delete(first)
    }
    this.values.set(key, value)
    this.size += value.text.length
  }
}

const caches = new WeakMap<object, ProjectionCache>()
export function cacheFor(owner: object) {
  let cache = caches.get(owner)
  if (!cache) {
    cache = new ProjectionCache()
    caches.set(owner, cache)
  }
  return cache
}
