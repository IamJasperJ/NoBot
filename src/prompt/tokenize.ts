import { createRequire } from 'node:module'
import type { Tiktoken } from 'tiktoken'

import type { TokenEncoding } from '../../shared/endpoints.ts'
export type Encoding = TokenEncoding
export type TokenRequest = { encoding: Encoding; text: string; ids?: boolean }
export type Count = { tokens: number; segmented: boolean; ids?: Uint32Array }

const require = createRequire(import.meta.url)
const encoders = new Map<Encoding, Tiktoken>()

// Only the synchronous SDK and the tokenizer worker instantiate the WASM encoder.
export function encoderFor(encoding: Encoding) {
  let encoder = encoders.get(encoding)
  if (!encoder) {
    encoder = require('tiktoken').get_encoding(encoding) as Tiktoken
    encoders.set(encoding, encoder)
  }
  return encoder
}

export function tokenize({ encoding, text, ids }: TokenRequest): Count {
  const encoder = encoderFor(encoding)
  const span = 512
  if (ids || text.length <= span) {
    const result = encoder.encode_ordinary(text)
    return { tokens: result.length, segmented: false, ...(ids && { ids: result }) }
  }

  // Long unbroken runs can be quadratic. Reuse repeated segments only within this call.
  let from = 0
  let total = 0
  const parts = new Map<string, number>()
  for (const match of text.matchAll(/[\p{L}\p{M}]+|[^\p{L}\p{N}\s]+|\s+/gu)) {
    if (match[0].length <= span) continue
    const end = match.index + match[0].length
    for (let cut = match.index + span; cut < end; cut += span) {
      if (/[\uDC00-\uDFFF]/.test(text[cut]!)) cut++
      const part = text.slice(from, cut)
      const tokens = parts.get(part) ?? encoder.encode_ordinary(part).length
      if (parts.size < 256) parts.set(part, tokens)
      total += tokens
      from = cut
    }
  }
  return { tokens: total + encoder.encode_ordinary(text.slice(from)).length, segmented: from > 0 }
}
