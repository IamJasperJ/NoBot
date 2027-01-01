import type { PlayerMessage } from '../chats/images.ts'
import type { Reply } from '../chats/message.ts'
import { DomainError } from '../i18n/index.ts'

import type { PreparedTurn, TurnSource } from './preparation.ts'

// Keep the revision check and all derived records inside the same synchronous transaction.
export function commitTurn(
  { store, cursor, worldId, historyMode }: TurnSource,
  model: string,
  { input, check, plan }: PreparedTurn,
  { question, originalQuestion, replies }: { question?: PlayerMessage; originalQuestion?: string; replies: Reply[] },
  restoreLimit: number,
) {
  return store.transaction(() => {
    check()
    store.modelLibrary.use(model)
    if (cursor) store.metadata.consumePrompts(cursor)
    if (input.type === 'continue') {
      if (!cursor) throw new DomainError('SAVED_CHAT_REQUIRED')
      const reply = replies[0]!
      const next = store.play.extend(cursor, reply)
      store.recordReports(next, next.leaf!, reply)
      if (reply.loreEffects) store.prompts.record(next.leaf!, reply.loreEffects)
      if (reply.variableWrites?.length) store.variables.record(next, reply.variableWrites)
      return { cursor: next, restored: store.transcript(next, next.leaf, restoreLimit, historyMode) }
    }
    return {
      cursor: store.saveRound(
        cursor,
        question && input.type === 'ask' && input.commandInput ? { ...question, commandInput: true } : question,
        replies,
        worldId,
        plan.speakers[0]?.user,
        plan.parent,
        originalQuestion,
      ),
    }
  })
}
