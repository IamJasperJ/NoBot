import { scriptActions } from './actions.js'
import { startDialogue } from './turn.js'
export function presetRunner(ctx, host, events, getContext) {
  // Execute in document order inside the isolated frame. Inline script errors are reported on the window.
  const actions = scriptActions(events, ctx.failed)
  function execute(script, bind) {
    const node = document.createElement('script')
    const owner = actions.register(script)
    // Lexical bindings keep identity stable in async callbacks and isolate duplicate declarations.
    const scope = { NoBot: Object.freeze({ ...window.NoBot, script: owner }), ...bind?.(owner) }
    const keys = Object.keys(scope)
    if (keys.some((name) => !/^[$A-Z_a-z][$\w]*$/.test(name))) throw Error('Invalid script binding')
    node.scope = scope
    node.textContent = `(({ ${keys.join(',')} })=>{\n${script.content}\n})(document.currentScript.scope)`
    let failed = false
    const onError = () => {
      failed = true
    }
    window.addEventListener('error', onError)
    try {
      document.body.append(node)
    } finally {
      node.remove()
      window.removeEventListener('error', onError)
    }
    if (failed)
      throw Error(
        document.documentElement.lang === 'en' ? `Script failed: ${script.name}` : `脚本启动失败：${script.name}`,
      )
  }

  let running
  return function runPreset(setup, bind) {
    if (running) return running
    const report = (message) => {
      const alert = document.querySelector('[role=alert]')
      if (alert) {
        alert.hidden = false
        alert.textContent = message
      }
    }
    const fail = (error) => {
      const message = String(error?.message || error).slice(0, 200)
      report(message)
      return message
    }
    async function launch() {
      await ctx.initialize()
      const preset = ctx.read('preset')
      if (!ctx.automatic || !preset.scripts?.length) throw Error('The current preset has no enabled scripts')
      const { scripts } = preset
      delete preset.scripts
      function displayEnabled() {
        const { paused, preset } = ctx.read('regex')
        return !paused && (!preset || preset.rules.some((r) => r.enabled && r.scope !== 'context'))
      }
      const display = await setup?.(preset, displayEnabled, fail)
      for (const script of scripts) execute(script, bind)
      actions.render()
      await ctx.flush()
      startDialogue(ctx, host, getContext, events)
      if (display) {
        display()
        ctx.observe((keys) => {
          if (keys.includes('regex')) display()
        })
      }
      host.ready()
    }
    let activated = false
    host.onState((state) => {
      if (state.mode !== 'live' || activated) return
      activated = true
      running = launch().catch((error) => host.ready(fail(error)))
      return running
    })
    return running
  }
}
