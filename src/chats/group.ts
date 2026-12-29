import type { GroupGeneration } from '../../shared/group.ts'
import { mentions, type ReplyMode } from '../../shared/group.ts'
import { DomainError } from '../i18n/index.ts'
import type { QuickReply } from '../play/schema.ts'
import type { AuthorNote } from '../prompt/preset.ts'
import type { ChatParticipant, Speakers } from './participant.ts'

export type { ReplyMode }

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
  groupGeneration?: GroupGeneration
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
  fresh?: boolean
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

// Queue whole-word matches in order, breaking ties by roster position. Also match unsegmented CJK names.
const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+/gu
function words(text: string) {
  return (
    text
      .toLowerCase()
      .replace(cjk, ' $& ')
      .match(/[\p{L}\p{N}_]+/gu) ?? []
  )
}

function naturalOrder(candidates: ChatParticipant[], text: string, random: () => number) {
  const names = new Map<string, ChatParticipant>()
  for (const actor of candidates) {
    for (const word of words(actor.data.name)) if (!names.has(word)) names.set(word, actor)
  }
  const picked = new Set<ChatParticipant>()
  for (const word of words(text)) {
    const actor = names.get(word)
    if (actor) picked.add(actor)
  }
  for (const [name, actor] of names) if (name.match(cjk) && text.includes(name)) picked.add(actor)
  // Sample without replacement so roster order does not always determine who speaks first.
  const remaining = [...candidates]
  while (remaining.length) {
    const actor = remaining.splice(Math.floor(random() * remaining.length), 1)[0]!
    if (random() < actor.data.talkativeness) picked.add(actor)
  }
  if (picked.size) return [...picked]
  const willing = candidates.filter((actor) => actor.data.talkativeness > 0)
  const pool = willing.length ? willing : candidates
  return [pool[Math.floor(random() * pool.length)]!]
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
  const mentioned = mentions(actors, question)
  if (mentioned.length) return mentioned.map((assistant) => ({ user, assistant }))
  const fresh = context.fresh ?? !!question
  if (mode === 'manual' && fresh) {
    if (context.deferManualSelection) return []
    throw new DomainError('MANUAL_SPEAKER_REQUIRED')
  }
  const active = actors.filter((actor) => !actor.muted)
  if (!active.length) throw new DomainError('ALL_SPEAKERS_MUTED')
  if (mode === 'all') return active.map((assistant) => ({ user, assistant }))
  const random = context.random ?? Math.random
  const one = (pool: ChatParticipant[]) => [{ user, assistant: pool[Math.floor(random() * pool.length)]! }]
  if (mode === 'manual') return one(active)
  if (mode === 'pooled') {
    const waiting = active.filter((p) => !context.spoken?.has(p.id))
    if (waiting.length) return one(waiting)
    return one(active.length > 1 ? active.filter((p) => p.id !== previous) : active)
  }
  if (mode === 'natural') {
    const candidates =
      fresh || context.allowSelfReplies || active.length === 1 ? active : active.filter((p) => p.id !== previous)
    return naturalOrder(candidates, fresh ? question : (context.last ?? ''), random).map((assistant) => ({
      user,
      assistant,
    }))
  }
  const index = actors.findIndex((actor) => actor.id === previous)
  const assistant = [...actors.slice(index + 1), ...actors.slice(0, index + 1)].find((actor) => !actor.muted)
  return [{ user, assistant }]
}
