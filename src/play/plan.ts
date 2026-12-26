import type { Message } from '@earendil-works/pi-ai'
import type { Operation } from '../../shared/generation.ts'
import { hasContent } from '../../shared/images.ts'
import { groupRandom, planSpeakers } from '../chats/group.ts'
import type { ChatParticipant, Speakers } from '../chats/participant.ts'
import type { ChatCursor, ChatStore } from '../chats/store.ts'
import type { HookFlow } from '../hooks/flow.ts'
import { invalid, sync } from '../hooks/stages.ts'
import { Conflict, DomainError } from '../i18n/index.ts'

export interface Plan {
  speakers: Speakers[]
  parent?: number
  path?: Message[]
}
export function isDraft(op: Operation) {
  return op.type === 'impersonate' || op.type === 'summarize'
}

// Previews and generation share the same speaker selection rules.
// Auto chat replans each step because the latest reply may change who speaks next.
export function planTurn(
  store: ChatStore,
  chat: ChatCursor | undefined,
  input: Operation,
  members: ChatParticipant[],
  historyLimit: number,
  historyMode: 'full' | 'visible',
  flow?: HookFlow,
  preview = false,
): Plan {
  if (input.type === 'ask' && !hasContent(input)) throw new DomainError('EMPTY_MESSAGE')
  if (!chat) {
    if (input.type === 'ask') return { speakers: [{}] }
    if (input.type === 'retry') throw new DomainError('NO_REPLY_TO_RETRY')
    throw new DomainError('SAVED_CHAT_REQUIRED')
  }
  const current = store.cursor(chat.id, chat.worldId)
  if (current.revision !== chat.revision) throw new Conflict('CHAT_REOPEN_REQUIRED')
  const user = members.find((p) => p.controller === 'human')
  if (input.type === 'impersonate') return { speakers: [{ user }] }
  if (input.type === 'summarize') return { speakers: [{}] }
  if (input.type === 'continue') {
    const id = store.play.continuation(chat)
    const assistant = members.find((p) => p.id === id)
    if (id && assistant?.controller !== 'ai') throw new DomainError('SPEAKER_UNAVAILABLE')
    return { speakers: [{ user, assistant }] }
  }
  if (input.type === 'retry') {
    if (!input.id) throw new DomainError('NO_REPLY_TO_RETRY')
    const parent = store.questionFor(chat, input.id)
    const path = store.transcript(chat, parent, historyLimit, historyMode)
    return { speakers: [store.participants.speakers(chat, input.id, members)], parent, path }
  }
  const { mode, allowSelfReplies } = store.options(chat)
  const auto = input.type === 'auto'
  if (auto && (mode === 'manual' || members.filter((p) => p.controller === 'ai' && !p.muted).length < 2))
    throw new DomainError('INVALID_AUTO_CHAT')
  const fresh = input.type === 'ask'
  const question = fresh ? input.text : ''
  const recent = store.play.conversation(chat, !fresh && mode === 'pooled')
  if (!fresh && !recent?.hasMessage) throw new DomainError('FIRST_MESSAGE_REQUIRED')
  const target = auto ? undefined : input.target
  const scope = { worldId: chat.worldId, chatId: chat.id }
  const selectors = !target && flow?.has('speakers') ? flow.matching('speakers', scope) : []
  let speakers = planSpeakers(members, auto && mode === 'all' ? 'round' : mode, recent.speaker, target, question, {
    last: recent.text,
    deferManualSelection: selectors.length > 0,
    fresh,
    spoken: fresh ? undefined : recent.spoken,
    allowSelfReplies,
    random: groupRandom(`${chat.id}/${chat.leaf}/${chat.revision}/${question}`),
  })
  if (selectors.length) {
    // Restrict overrides to the current roster. Explicit targets, continuations and retries keep their identity.
    const eligible = members.filter(
      (p) => p.controller === 'ai' && (!p.muted || speakers.some((s) => s.assistant?.id === p.id)),
    )
    const actors = Object.freeze(
      eligible.map((p) => Object.freeze({ id: p.id, characterId: p.characterId, name: p.data.name })),
    )
    for (const { callback } of selectors) {
      const selected = Object.freeze(speakers.flatMap((pair) => (pair.assistant ? [pair.assistant.id] : [])))
      const ids = sync('speakers', () =>
        callback(Object.freeze({ ...scope, preview, operation: input.type, text: question, actors, selected })),
      )
      if (ids === undefined) continue
      if (!Array.isArray(ids) || ids.length > eligible.length || new Set(ids).size !== ids.length) invalid()
      if (!ids.length) throw new DomainError('HOOK_BLOCKED')
      speakers = ids.map((id) => {
        const assistant = eligible.find((p) => p.id === id)
        if (!assistant) invalid()
        return { user, assistant }
      })
    }
    if (!speakers.length) throw new DomainError('MANUAL_SPEAKER_REQUIRED')
  }
  return { speakers: auto ? speakers.slice(0, 1) : speakers }
}
