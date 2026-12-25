import { DomainError } from '../i18n/index.ts'
import type { QuickReply } from '../play/schema.ts'
import type { AuthorNote } from '../prompt/preset.ts'
import type { ChatParticipant, Speakers } from './participant.ts'

export type ReplyMode = 'round' | 'all' | 'manual' | 'natural' | 'pooled'

export interface Roster {
  player: string | null
  actors: string[]
  muted: string[]
}

export interface ChatOptions {
  title: string
  model: string | null
  pinned: boolean
  mode: ReplyMode
  allowSelfReplies: boolean
  quickReplies: QuickReply[]
  syncWorldTime: boolean
  scene: string
  promptPreset: string | null
  authorNote: AuthorNote | null
}

export function validateRoster(input: Roster) {
  const ids = new Set(input.actors)
  if (input.actors.length > 12) throw new DomainError('TOO_MANY_ACTORS')
  if (ids.size !== input.actors.length || (input.player && ids.has(input.player))) {
    throw new DomainError('DUPLICATE_CHAT_ROLE')
  }
  if (input.muted.some((id) => !ids.has(id))) throw new DomainError('INVALID_MUTE_TARGET')
}

export interface ReplyContext {
  last?: string
  spoken?: Set<string>
  allowSelfReplies?: boolean
  deferManualSelection?: boolean
  random?: () => number
}

// Use the same seed for preview and generation so sending a message does not change the chosen speakers.
export function groupRandom(seed: string) {
  let x = 2166136261
  for (let i = 0; i < seed.length; i++) x = Math.imul(x ^ seed.charCodeAt(i), 16777619)
  return () => {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0
    return x / 4294967296
  }
}

function namesIn(text: string, name: string) {
  const line = text.toLowerCase()
  const cjk = /\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}/u
  const insideWord = (ch: string) => !cjk.test(ch) && /[\p{L}\p{N}_]/u.test(ch)
  return name
    .toLowerCase()
    .split(/\s+/)
    .some((part) => {
      if (cjk.test(part)) return line.includes(part)
      let offset = line.indexOf(part)
      while (offset !== -1) {
        if (!insideWord(line[offset - 1] ?? '') && !insideWord(line[offset + part.length] ?? '')) return true
        offset = line.indexOf(part, offset + 1)
      }
      return false
    })
}

// Explicit mentions override the speaking order and can invite a muted member for this turn only.
export function planSpeakers(
  members: ChatParticipant[],
  mode: ReplyMode,
  previous: string | null,
  target?: string,
  question = '',
  context: ReplyContext = {},
): Speakers[] {
  const user = members.find((p) => p.controller === 'human')
  const actors = members.filter((p) => p.controller === 'ai')
  if (target) {
    const assistant = actors.find((actor) => actor.id === target)
    if (!assistant) throw new DomainError('INVALID_ACTOR')
    return [{ user, assistant }]
  }
  if (!actors.length) return [{ user }]
  const names = new Set([...question.matchAll(/(?:^|\s)@([^，。？！、,?！!:\s：]+)/gu)].map((m) => m[1]))
  const mentioned = actors.filter((actor) => names.has(actor.data.name))
  if (mentioned.length) return mentioned.map((assistant) => ({ user, assistant }))
  if (mode === 'manual' && context.deferManualSelection) return []
  if (mode === 'manual') throw new DomainError('MANUAL_SPEAKER_REQUIRED')
  const active = actors.filter((actor) => !actor.muted)
  if (!active.length) throw new DomainError('ALL_SPEAKERS_MUTED')
  if (mode === 'all') return active.map((assistant) => ({ user, assistant }))
  if (mode === 'pooled' || mode === 'natural') {
    const random = context.random ?? Math.random
    const one = (pool: ChatParticipant[]) => [{ user, assistant: pool[Math.floor(random() * pool.length)]! }]
    if (mode === 'pooled') {
      const waiting = active.filter((p) => !context.spoken?.has(p.id))
      return one(waiting.length ? waiting : active)
    }
    const line = question || context.last || ''
    const candidates = active.filter((p) => question || context.allowSelfReplies || p.id !== previous)
    const named = candidates.filter((p) => namesIn(line, p.data.name))
    const spontaneous = candidates.filter((p) => !named.includes(p) && random() < p.data.talkativeness)
    const picked = [...named, ...spontaneous]
    return picked.length
      ? picked.map((assistant) => ({ user, assistant }))
      : one(candidates.length ? candidates : active)
  }
  const index = actors.findIndex((actor) => actor.id === previous)
  const assistant = [...actors.slice(index + 1), ...actors.slice(0, index + 1)].find((actor) => !actor.muted)
  return [{ user, assistant }]
}
