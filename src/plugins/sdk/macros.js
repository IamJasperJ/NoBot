import { expandTemplate, hasMacros } from '../../macros/evaluator.ts'
import { participantNames } from '../../macros/names.ts'
import { readDocument, readOperation } from '../../macros/reads.ts'

// Read only scopes needed by this expansion, including pending changes.
function resolver(ctx, getVariables, chat, singleActor) {
  const loaded = new Map()
  function read(scope) {
    if (!loaded.has(scope)) loaded.set(scope, getVariables({ type: scope }))
    return loaded.get(scope)
  }
  return (name, args) => {
    const privateRead = name === 'getprivate' || name === 'getprivatepath'
    const op = readOperation(privateRead ? (name === 'getprivate' ? 'getvar' : 'getpath') : name, args.length)
    const key = args[0]
    if (
      !op ||
      !key ||
      key.length > 64 ||
      !/^[\p{L}\p{N}_.-]+$/u.test(key) ||
      ['__proto__', 'prototype', 'constructor'].includes(key)
    )
      return
    const scope = privateRead ? 'character' : (op.scope ?? 'chat')
    const grant =
      scope === 'chat'
        ? 'variables.read'
        : scope === 'character'
          ? 'characterVariables.read'
          : scope === 'global'
            ? 'global.read'
            : 'documents.read'
    if (!ctx.can(grant) || (privateRead && !singleActor)) return
    if (scope === 'message' && !chat.at(-1)?.id) return
    let data = read(scope)
    if (scope === 'chat' && !Object.hasOwn(data, key) && ctx.can('documents.read') && ctx.read('messages').inheritWorld)
      data = read('world')
    return readDocument(data, op.kind, key, args.slice(1))
  }
}

// Resolve history lazily against the latest public messages without exposing placeholders.
function recent(rows) {
  const history = []
  let player = false,
    assistant = false
  for (let i = rows.length - 1; i >= 0 && (!player || !assistant); i--) {
    const m = rows[i]
    if (!m || m.is_system || m.reference || (m.is_user ? player : assistant)) continue
    if (m.is_user) player = true
    else assistant = true
    history.unshift({ role: m.is_user ? 'user' : 'assistant', text: m.mes, timestamp: m.timestamp })
  }
  return history
}

export function substitute(text, ctx, { name1, name2, chat, characters, characterId }, getVariables) {
  if (!hasMacros(text)) return expandTemplate(text, {})
  const env = ctx.macroContext
  const names =
    env?.names ??
    participantNames(
      name1,
      name2,
      characters.map((m, i) => ({ id: String(i), name: m.name, muted: m.muted })),
      String(characterId ?? 0),
    )
  let history
  const last = chat.at(-1)
  const seed = String(ctx.read('messages').chatId)
  return expandTemplate(text, { ...names, ...(env && { model: env.model }) }, undefined, undefined, {
    now: env?.now ?? Date.now(),
    offset: env?.offset,
    locale: env?.locale ?? ctx.language,
    seed,
    randomSeed: `${seed}/${ctx.revision}`,
    state: {
      floorCount: () => chat.length,
      lastGenerationType: env?.trigger,
      firstIncludedMessageId: env?.firstIncluded,
      firstDisplayedMessageId: env?.firstDisplayed,
      isMobile: env?.isMobile,
      currentSwipeId: () => (last?.swipe_id === undefined ? undefined : last.swipe_id + 1),
      lastSwipeId: () => (ctx.can('messages.swipes') ? last?.swipes?.length : undefined),
    },
    get history() {
      history ??= recent(chat)
      return history
    },
    resolve: resolver(ctx, getVariables, chat, characters.length === 1),
  })
}
