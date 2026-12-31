import { estimateBytes } from '../prompt/budget.ts'
import type { TokenMeter } from '../prompt/token-counter.ts'

// The reference measures two separate strings: prior recursion text and this
// pass's entries. Its OpenAI counter wraps each nonempty string once, charging
// three message tokens and three reply priming tokens (no role field).
type Cost = { tokens: number; bytes: number; first: string; last: string; single: boolean }
export const emptyCost: Cost = { tokens: 0, bytes: 0, first: '', last: '', single: false }

export function loreCost(value: Cost, meter?: TokenMeter) {
  const framing = value.first && meter?.encoding && meter.chatCompletion ? 6 : 0
  return value.tokens + estimateBytes(value.bytes) + framing
}

export function* lineCost(text: string, meter?: TokenMeter) {
  if (!text) return emptyCost
  const line = `${text}\n`
  const count = meter ? yield* meter.count(line) : undefined
  return {
    tokens: count ?? 0,
    bytes: count === undefined ? Buffer.byteLength(line) : 0,
    first: line,
    last: line,
    single: true,
  }
}

// Ordinary newline boundaries are independent in cl100k and o200k. Blank
// lines and o200k slash runs can instead extend the preceding token group.
// Keep only the exposed edges so we never recount the entire stable prefix.
export function* joinCost(a: Cost, b: Cost, meter?: TokenMeter) {
  if (!a.first) return b
  if (!b.first) return a
  const result: Cost = {
    tokens: a.tokens + b.tokens,
    bytes: a.bytes + b.bytes,
    first: a.first,
    last: b.last,
    single: false,
  }
  if (!meter?.encoding) return result
  const slash = meter.encoding === 'o200k_base' && b.first.startsWith('/') && /[^\s\p{L}\p{N}][\r\n]+$/u.test(a.last)
  if (!slash && !/^\s*[\r\n]/.test(b.first)) return result
  // A book made entirely of slash or whitespace runs would otherwise force
  // quadratic prefix counts. Report this split explicitly to the prompt meter.
  if (a.last.length + b.first.length > 4096) {
    meter.markSegmented()
    return result
  }
  const edge = a.last + b.first
  const left = yield* meter.count(a.last)
  const right = yield* meter.count(b.first)
  const joined = yield* meter.count(edge)
  if (left !== undefined && right !== undefined && joined !== undefined) result.tokens += joined - left - right
  if (a.single) result.first = edge
  if (b.single) result.last = edge
  result.single = a.single && b.single
  return result
}
