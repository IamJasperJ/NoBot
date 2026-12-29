import type { ChatCursor, ChatStore } from '../chats/store.ts'
import { historyPageSize } from '../chats/transcript.ts'
import { Conflict } from '../i18n/index.ts'
import { hasMacros } from '../macros/engine.ts'
import { defaultModel } from '../providers/models.ts'
import { usesRegexMacros } from '../regex/apply.ts'
import { logFailure } from '../runtime/log.ts'
import { prepareRound } from './context.ts'
import { completionCounter } from './encoding.ts'
import { prepareDialogue } from './history.ts'
import { TokenMeter } from './token-counter.ts'
import { runSteps } from './work.ts'

// Only prepare immutable inputs. Selecting a chat must never run a plugin,
// evaluate lore, grant a tool, contact a provider or consume a random choice.
export function* warmPrompt(store: ChatStore, chat: ChatCursor) {
  const members = store.participants.list(chat, true)
  const actors = members.filter((m) => m.controller === 'ai')
  if (actors.length > 1) return
  const settings = store.preferences.read()
  const model = store.catalog.resolveModel(store.options(chat).model ?? settings.model ?? defaultModel)
  const speakers = { assistant: actors[0], user: members.find((m) => m.controller === 'human') }
  const { round, check } = yield* prepareRound(store, chat.worldId, chat, model, [speakers], true, members)
  if (!round.policy.structured || round.counter) return
  const encoder = completionCounter(model.id, model.encoding)
  const preset = round.selected.preset
  const enabled = new Set(preset.order.filter((p) => p.enabled).map((p) => p.identifier))
  const meter = new TokenMeter(encoder, true)
  yield* meter.prefetch(
    preset.prompts.filter((p) => enabled.has(p.identifier) && !hasMacros(p.content)).map((p) => p.content),
  )
  if (!chat.leaf || usesRegexMacros(round.regex) || store.hooks.snapshot().has('history')) return
  check()
  const limit = Math.min(settings.historyLimit ?? Infinity, historyPageSize * 2)
  const dialogue = prepareDialogue(round, 0, store.macros(chat).regex)
  yield* store.promptHistory(chat, limit, 'visible', {
    available: Infinity,
    scanDepth: 0,
    meter,
    project(page, offset, commands) {
      check()
      return dialogue.measure(page, offset + 1, commands)
    },
  })
}

export function createWarmup(store: ChatStore) {
  let timer: NodeJS.Timeout | undefined
  let active: AbortController | undefined
  function stop() {
    clearTimeout(timer)
    active?.abort()
    active = undefined
  }
  const unsubscribe = store.hooks.on('generation.started', stop)
  return {
    schedule(chat: ChatCursor | undefined) {
      stop()
      if (!chat) return
      timer = setTimeout(() => {
        const controller = new AbortController()
        active = controller
        void runSteps(warmPrompt(store, chat), controller.signal)
          .catch((error) => {
            if (!controller.signal.aborted && !(error instanceof Conflict))
              logFailure({ event: 'prompt.warmup_failed' }, error)
          })
          .finally(() => {
            if (active === controller) active = undefined
          })
      }, 350).unref()
    },
    close() {
      unsubscribe()
      stop()
    },
  }
}
