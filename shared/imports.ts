// Local card containers may include both V2 and V3 metadata alongside the avatar.
export const maxCardBytes = 32 * 1024 * 1024

// Multiple definitions can coexist in a single PNG. Invalid choices are visible but cannot be selected.
export type CardVariant =
  | { index: number; invalid: true }
  | {
      index: number
      invalid?: false
      name: string
      version: 2 | 3
      description: number
      opening: string
      alternates: number
      notes: number
      tags: number
      entries: number
    }

export interface CardChoices {
  variants: CardVariant[]
  ticket?: string
}

export interface RelatedBook {
  title: string
  key: string
  kind: 'inline' | 'remote' | 'local' | 'unsupported'
  source?: string
  bookId?: string
  linked: boolean
}

// The library needs a face and import counts, never the original book or embedded assets.
export interface CardReceipt {
  inactiveImages?: number
  id: string
  name: string
  avatar: string | null
  rules: number
  book?: { total: number; skipped: number }
}
