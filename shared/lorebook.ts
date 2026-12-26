// Standalone V3 books store entries under data. Embedded books and plain entry files expose entries directly.
export function bookData(value: unknown) {
  if (!value || typeof value !== 'object') return
  const book = 'spec' in value && value.spec === 'lorebook_v3' && 'data' in value ? value.data : value
  if (!book || typeof book !== 'object' || !('entries' in book) || !book.entries || typeof book.entries !== 'object')
    return
  return { ...book, entries: book.entries }
}
