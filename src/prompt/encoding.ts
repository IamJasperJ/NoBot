import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import type { Tiktoken } from 'tiktoken'

const require = createRequire(import.meta.url)
const encoders = new Map<string, ReturnType<typeof createEncoder>>()

function createEncoder(encoding: 'cl100k_base' | 'o200k_base') {
  const counts = new Map<string, number>()
  const encoder: Tiktoken = require('tiktoken').get_encoding(encoding)
  function count(text: string) {
    const key = createHash('sha256').update(text).digest('base64')
    const cached = counts.get(key)
    if (cached !== undefined) return cached
    const tokens = encoder.encode_ordinary(text).length
    if (counts.size >= 8192) counts.delete(counts.keys().next().value!)
    counts.set(key, tokens)
    return tokens
  }
  // A single unbroken BPE run can take quadratic time. Keep normal prose intact;
  // split only pathological runs, and mark the result as approximate at those boundaries.
  function measure(text: string, approximate: () => void) {
    const span = 512
    if (text.length <= span) return count(text)
    let from = 0,
      total = 0
    for (const match of text.matchAll(/[\p{L}\p{M}]+|[^\p{L}\p{N}\s]+|\s+/gu)) {
      if (match[0].length <= span) continue
      approximate()
      const end = match.index + match[0].length
      for (let cut = match.index + span; cut < end; cut += span) {
        if (/[\uDC00-\uDFFF]/.test(text[cut]!)) cut++
        total += count(text.slice(from, cut))
        from = cut
      }
    }
    return total + count(text.slice(from))
  }
  return { encoding, measure, ids: (text: string) => encoder.encode_ordinary(text) }
}

// Share a bounded cache of digests and counts per encoding, never prompt text.
export function completionCounter(modelId: string) {
  const name = /(?:gpt-4(?:o|\.1|\.5)|gpt-[56]|(?:^|\/)o[134]\b)/i.test(modelId) ? 'o200k_base' : 'cl100k_base'
  let encoder = encoders.get(name)
  if (!encoder) {
    encoder = createEncoder(name)
    encoders.set(name, encoder)
  }
  return encoder
}
export type CompletionCounter = ReturnType<typeof createEncoder>
