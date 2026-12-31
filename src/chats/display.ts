import { hash } from 'node:crypto'
import type { DisplaySource } from '../../shared/plugins.ts'

function index(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function text(value: unknown) {
  if (typeof value === 'string' && value.length <= 80000 && value.trim()) return value
}

// Read only the requested fields on the current page. No attachment payload,
// private transcript or history window is passed through a plugin callback.
export function metadataDisplay(sources: readonly DisplaySource[] = []) {
  const paths: Record<string, string> = {}
  const columns = ["x.data -> '$.extra.display_text'"]
  for (const [i, source] of sources.entries()) {
    paths[`source${i}`] = `$.extra.${source.field}`
    columns.push(`x.data -> $source${i}`)
  }
  const column = `CASE WHEN x.message_id IS NOT NULL AND m.edited_at IS NULL THEN json_array(${columns.join(',')}) END`
  const revision = sources.length ? hash('sha256', JSON.stringify(sources), 'base64url') : undefined
  function read(raw: unknown, role: unknown, content: string) {
    if (typeof raw !== 'string') return
    const [standard, ...records]: unknown[] = JSON.parse(raw)
    for (const [i, source] of sources.entries()) {
      const record = records[i]
      if (role !== source.role || !content.trim() || !record || typeof record !== 'object' || Array.isArray(record))
        continue
      const value = record as Record<string, unknown>
      if (value.version !== source.version || value[source.matches] !== content) continue
      if (source.indexes?.some((k) => !index(value[k]))) continue
      if (source.optionalIndexes?.some((k) => Object.hasOwn(value, k) && !index(value[k]))) continue
      const body = text(value[source.text])
      if (body) return body
    }
    return text(standard)
  }
  return { column, paths, read, revision }
}
