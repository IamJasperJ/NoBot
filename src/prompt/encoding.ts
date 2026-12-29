import { hash } from 'node:crypto'
import { modelEncoding } from '../../shared/endpoints.ts'
import { tokenizer } from './token-queue.ts'
import { type Count, type Encoding, type TokenRequest, tokenize } from './tokenize.ts'
import { compute, type Steps } from './work.ts'

const encoders = new Map<Encoding, CompletionCounter>()

function createEncoder(encoding: Encoding) {
  const counts = new Map<string, Count>()
  function* batch(input: TokenRequest[]) {
    return yield* compute(
      () => input.map(tokenize),
      (signal) => tokenizer(encoding).submit(input, signal),
    )
  }

  // Batch independent fragments without joining them: a BPE merge across a
  // boundary would give a different answer. Cache only digests and counts.
  function* measureMany(texts: string[]): Steps<Count[]> {
    const result: Count[] = []
    const missing = new Map<string, { text: string; positions: number[] }>()
    for (const [i, text] of texts.entries()) {
      const key = hash('sha256', Buffer.from(text, 'utf16le'), 'base64')
      const cached = counts.get(key)
      if (cached) {
        result[i] = cached
        continue
      }
      const prior = missing.get(key)
      if (prior) prior.positions.push(i)
      else missing.set(key, { text, positions: [i] })
    }
    const entries = [...missing]
    for (let i = 0; i < entries.length; ) {
      const input: TokenRequest[] = []
      let size = 0
      const start = i
      do {
        const text = entries[i++]![1].text
        input.push({ encoding, text })
        size += text.length
      } while (i < entries.length && input.length < 32 && size < 16384)
      const values = yield* batch(input)
      for (const [j, value] of values.entries()) {
        const [key, { positions }] = entries[start + j]!
        if (counts.size >= 8192) counts.delete(counts.keys().next().value!)
        counts.set(key, value)
        for (const index of positions) result[index] = value
      }
    }
    return result
  }
  function* measure(text: string) {
    return (yield* measureMany([text]))[0]!
  }
  function* ids(text: string) {
    return (yield* batch([{ encoding, text, ids: true }]))[0]!.ids!
  }
  return { encoding, measure, measureMany, ids, warm: () => tokenizer(encoding).warm() }
}

export function completionCounter(modelId: string, name: Encoding = modelEncoding(modelId)) {
  let encoder = encoders.get(name)
  if (!encoder) {
    encoder = createEncoder(name)
    encoders.set(name, encoder)
  }
  return encoder
}

export type CompletionCounter = ReturnType<typeof createEncoder>
