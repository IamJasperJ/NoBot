import { createHash } from 'node:crypto'
import type { Count, Encoding } from './tokenize.ts'
import type { Steps } from './work.ts'

const encoders = new Map<Encoding, CompletionCounter>()

function createEncoder(encoding: Encoding) {
  const counts = new Map<string, Count>()
  function* measure(text: string): Steps<Count> {
    const key = createHash('sha256').update(text, 'utf16le').digest('base64')
    const cached = counts.get(key)
    if (cached) return cached
    const value = yield { encoding, text }
    if (counts.size >= 8192) counts.delete(counts.keys().next().value!)
    counts.set(key, value)
    return value
  }
  function* ids(text: string): Steps<Uint32Array> {
    const result = yield { encoding, text, ids: true }
    return result.ids!
  }
  return { encoding, measure, ids }
}

// Look up the complete fragment before segmentation. Retain no source text or token IDs.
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
