import { ruleSources } from '../../shared/regex.ts'
import { DomainError } from '../i18n/index.ts'
import { compute, type Steps } from '../prompt/work.ts'
import { WorkerQueue } from '../runtime/worker-queue.ts'
import { growthLimit, type MacroRenderer, type Rule, usesRegexMacros } from './apply.ts'
import { projectionKey } from './cache.ts'
import { execute, type Line, type Projected, type ProjectionRequest } from './execute.ts'

const queue = new WorkerQueue<ProjectionRequest, Projected[]>({
  url: new URL('./worker.ts', import.meta.url),
  timeout: 10_000,
  busy: 'REGEX_BUSY',
  failed: 'REGEX_WORKER_FAILED',
})

// The same per-turn expansion budget covers all pages, including cache hits.
// Do not send rows already projected for this account to another thread.
export function createProjection(rules: Rule[], render?: MacroRenderer, display = false) {
  const dynamic = usesRegexMacros(rules)
  const cache = !dynamic && rules.length ? render?.cache : undefined
  const key = cache && projectionKey(rules)
  let remaining = growthLimit

  return function* project(lines: Line[]): Steps<Projected[]> {
    if (!rules.length) return lines.map(({ text }) => ({ text, growth: 0 }))
    const result: Projected[] = []
    const keys = key && lines.map(key)
    let cursor = 0
    while (cursor < lines.length) {
      const start = cursor
      const pending: Line[] = []
      const indices: number[] = []
      let size = 0
      do {
        const index = cursor++
        const line = lines[index]!
        const hit = keys && cache?.get(keys[index]!)
        if (hit) result[index] = hit
        else {
          pending.push(line)
          indices.push(index)
          size += line.text.length
        }
      } while (cursor < lines.length && cursor - start < 64 && size < 65536)
      if (pending.length) {
        const speakers = new Set<string>()
        if (dynamic) {
          for (const line of pending) if (line.speakerId) speakers.add(line.speakerId)
          for (const rule of rules) if ('speakerId' in rule && rule.speakerId) speakers.add(rule.speakerId)
        }
        const request = { rules, lines: pending, display, bindings: dynamic ? render?.snapshot?.(speakers) : undefined }
        const values = yield* compute(
          () => execute(request),
          (signal) => queue.submit(request, signal),
        )
        for (const [i, row] of values.entries()) result[indices[i]!] = row
      }
      for (let i = start; i < cursor; i++) {
        const row = result[i]!
        if (row.error && !display) {
          const { code, name, origin } = row.error
          throw new DomainError(code, {}, name ? { label: ruleSources[origin], name } : undefined)
        }
        remaining -= row.growth
        if (remaining < 0) {
          if (!display) throw new DomainError('REGEX_OUTPUT_LIMIT')
          result[i] = { text: lines[i]!.text, growth: 0, error: { code: 'REGEX_OUTPUT_LIMIT', origin: 'chat' } }
        } else if (keys) cache!.set(keys[i]!, row)
      }
      if (cursor < lines.length) yield
    }
    return result
  }
}
