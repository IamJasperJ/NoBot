import type { Tag } from './filters.ts'

export type Segment = { text: string; tag?: Tag }
type Range = { start: number; end: number; body: string; tag: Tag }

// A declarative display rule may match paired tags, or a prefix terminated by a close tag.
// Ignore Markdown examples and escaped delimiters. Never interpret raw HTML as controls.
function ranges(text: string, tags: Tag[], streaming = false) {
  if (!tags.length || !text.includes('<')) return []
  const byName = new Map(tags.map((t) => [t.name.toLowerCase(), t]))
  const tokens = /^ {0,3}(`{3,}|~{3,})[^\n]*|^ {0,3}>[^\n]*|\\.|`+|<(\/?)([a-z][\w~-]{0,47})\s*>/gim
  const result: Range[] = []
  let fence = '',
    inline = 0
  let open: { start: number; from: number; tag: Tag } | undefined
  let prefix: { end: number; to: number; tag: Tag } | undefined
  for (const match of text.matchAll(tokens)) {
    if (match[1] && !inline) {
      if (!fence) fence = match[1]
      else if (match[1][0] === fence[0] && match[1].length >= fence.length) fence = ''
      continue
    }
    if (fence) continue
    if (match[0][0] === '`') {
      if (inline === match[0].length) inline = 0
      else if (!inline) inline = match[0].length
      continue
    }
    if (inline || !match[3]) continue
    const tag = byName.get(match[3].toLowerCase())
    if (!tag) continue
    const end = match.index + match[0].length
    if (!match[2]) {
      if (!open) open = { start: match.index, from: end, tag }
    } else if (open?.tag === tag) {
      result.push({ start: open.start, end, body: text.slice(open.from, match.index).trim(), tag })
      open = undefined
    } else if (!open && tag.leading && !result.some((r) => r.tag === tag)) {
      prefix = { end, to: match.index, tag }
    }
    if (result.length >= 32) break
  }
  if (streaming && open?.tag.stream)
    result.push({ start: open.start, end: text.length, body: text.slice(open.from), tag: open.tag })
  if (!prefix) return result
  const first = { start: 0, end: prefix.end, body: text.slice(0, prefix.to).trim(), tag: prefix.tag }
  return [first, ...result.filter((r) => r.start >= first.end)]
}

export function segments(text: string, source: string, tags: Tag[], streaming = false): Segment[] {
  const parts: Segment[] = []
  const trailing: Segment[] = []
  const found = ranges(text, tags, streaming)
  // Some display filters remove an entire annotated span. Restore only explicitly requested
  // sections from the public text, leaving every other substitution and exclusion intact.
  if (source !== text) {
    const missing = tags.filter((t) => t.kind !== 'hide' && t.recover && !found.some((r) => r.tag === t))
    if (missing.length) {
      for (const r of ranges(source, missing)) {
        if (r.body && !text.includes(r.body)) {
          const group = r.tag.kind === 'choices' ? trailing : parts
          group.push({ text: r.body, tag: r.tag })
        }
      }
    }
  }
  let offset = 0
  for (const r of found) {
    if (r.start > offset) parts.push({ text: text.slice(offset, r.start) })
    if (r.body && r.tag.kind !== 'hide') parts.push({ text: r.body, tag: r.tag })
    offset = r.end
  }
  if (offset < text.length) parts.push({ text: text.slice(offset) })
  return parts.concat(trailing)
}
