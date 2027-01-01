import { observePresentation } from '../panel-floating.js'
import { exposeCompatibility } from './compatibility.js'
import { chatContext } from './context.js'
import { eventApi } from './events.js'
import { injectionApi } from './injections.js'
import { messageApi } from './messages.js'
import { presetApi } from './presets.js'
import { presetRunner } from './runner.js'
import { createSession } from './session.js'
import { variableApi } from './variables.js'
import { worldbookApi } from './worldbooks.js'

function install(host) {
  observePresentation(host)
  const events = eventApi(host)
  const ctx = createSession(host)
  const variables = variableApi(ctx)
  const context = chatContext(ctx, host, events, variables.getVariables)
  const api = Object.freeze({
    ...events,
    ...injectionApi(ctx, host),
    ...messageApi(ctx),
    ...variables,
    ...presetApi(ctx),
    ...worldbookApi(ctx, host),
    substitudeMacros: context.substitudeMacros,
  })
  const runner = presetRunner(ctx, host, events, context.getContext)
  const sdk = Object.freeze({
    ...host,
    ...context,
    ...api,
    generateDraft: ctx.generateDraft,
    generateDraftResult: ctx.generateDraftResult,
    cancelDraft: ctx.cancelDraft,
    executeProgram: ctx.executeProgram,
    prefetchMessages: ctx.prefetchMessages,
    initialize: ctx.initialize,
    flush: ctx.flush,
    runPreset: runner,
  })
  window.NoBot = sdk
  if (document.documentElement.dataset.api !== 'native') exposeCompatibility(window, api)
}
install(window.NoBot)
