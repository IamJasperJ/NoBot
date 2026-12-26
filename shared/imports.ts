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
