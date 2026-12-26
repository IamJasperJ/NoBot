import { hasContent } from './images.ts'

export const replyModes = ['round', 'all', 'manual', 'natural', 'pooled'] as const
export type ReplyMode = (typeof replyModes)[number]

type Actor = { muted: boolean; data: { name: string } }

// Deduplicate mentions in input order. Prefer full names so @Alice Chen does not also select Alice.
export function mentions<T extends Actor>(actors: T[], text: string) {
  if (!text.includes('@')) return []
  const line = text.toLowerCase()
  const names = actors
    .map((actor) => ({ actor, name: actor.data.name.toLowerCase() }))
    .sort((a, b) => b.name.length - a.name.length)
  const selected = new Set<T>()
  for (const match of line.matchAll(/(?:^|[\s\p{P}])@/gu)) {
    const offset = match.index + match[0].length
    const found = names.find(
      ({ name }) =>
        line.startsWith(name, offset) &&
        (offset + name.length === line.length || /[\s\p{P}]/u.test(line[offset + name.length]!)),
    )
    if (found) selected.add(found.actor)
  }
  return [...selected]
}

export function shouldWriteOnly(mode: ReplyMode, actors: Actor[], text: string, images?: string[]) {
  return (
    hasContent({ text, images }) &&
    actors.length > 0 &&
    (mode === 'manual' || actors.every((p) => p.muted)) &&
    !mentions(actors, text).length
  )
}
