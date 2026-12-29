import { createHash } from 'node:crypto'
import type { RelatedBook } from '../../shared/imports.ts'
import { bookData } from '../../shared/lorebook.ts'
import type { CharacterData } from '../characters/character.ts'
import { DomainError } from '../i18n/index.ts'
import { resolveSource } from './providers.ts'

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

function text(value: unknown) {
  return typeof value === 'string' ? value.trim() : ''
}

function digest(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

export function bookSource(value: string) {
  const source = resolveSource(value)
  if (source.kind !== 'lorebook') throw new DomainError('IMPORT_KIND_MISMATCH')
  return `lorebooks/${source.id}`
}

// Keep references inert until the user selects one. Only recognized lorebook paths can trigger a download.
export function references(card: CharacterData) {
  const { world, extraBooks, chub } = card.extensions
  const items = new Map<string, { info: RelatedBook; raw?: unknown }>()
  function add(value: unknown, local = false) {
    const ref = record(value)
    const raw = bookData(ref.book) ? ref.book : bookData(value) ? value : undefined
    const path = text(value) || text(ref.path) || text(ref.full_path) || text(ref.url)
    const title = (text(record(raw).name) || text(ref.name) || path || text(ref.title) || String(ref.id ?? '—')).slice(
      0,
      120,
    )
    let source: string | undefined
    let kind: RelatedBook['kind'] = 'unsupported'
    if (raw) {
      kind = 'inline'
      source = `inline/${digest(raw)}`
    } else if (local && path && !/^https?:|^lorebooks\//i.test(path)) kind = 'local'
    else if ([ref.commit_ref, ref.version].every((v) => !v || v === 'main' || v === 'HEAD')) {
      const key = path || (Number.isSafeInteger(ref.id) ? `lorebooks/${ref.id}` : '')
      try {
        source = bookSource(key)
        kind = 'remote'
      } catch (error) {
        if (!(error instanceof DomainError)) throw error
      }
    }
    const key = digest([kind, source ?? value])
    if (!items.has(key)) items.set(key, { info: { title, key, kind, source, linked: false }, raw })
  }
  if (text(world)) add(world, true)
  if (Array.isArray(extraBooks)) for (const name of extraBooks) if (text(name)) add(name, true)
  const related = record(chub).related_lorebooks
  if (Array.isArray(related)) for (const ref of related) add(ref)
  return items
}
