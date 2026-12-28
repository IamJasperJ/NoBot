// Standalone documents and explicitly fenced HTML are the only executable message formats.
// Preserve all other fences, including examples containing nested backticks.
export function messageDocuments(text: string) {
  const parts: { text: string; interactive?: boolean }[] = []
  if (!/<script\b|\son[a-z]+\s*=/i.test(text)) return [{ text, interactive: false }]
  if (/^\s*(?:<!doctype\s+html\b|<html\b)/i.test(text)) return [{ text, interactive: true }]
  let open: { marker: string; start: number; body: number; html: boolean } | undefined
  let offset = 0
  for (const m of text.matchAll(/^ {0,3}(`{3,}|~{3,})([^\r\n]*)/gm)) {
    const marker = m[1]!
    const label = m[2]!.trim()
    if (!open) {
      open = { marker, start: m.index, body: m.index + m[0].length, html: /^html$/i.test(label) }
      continue
    }
    if (label || !marker.startsWith(open.marker)) continue
    const body = text.slice(open.body, m.index).trim()
    if (open.html && /<script\b|\son[a-z]+\s*=/i.test(body)) {
      if (open.start > offset) parts.push({ text: text.slice(offset, open.start) })
      parts.push({ text: body, interactive: true })
      offset = m.index + m[0].length
    }
    open = undefined
  }
  if (offset < text.length) parts.push({ text: text.slice(offset) })
  return parts
}
