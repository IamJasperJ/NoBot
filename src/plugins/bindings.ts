import type { HookScope, Hooks } from '../hooks/bus.ts'

// Stage declarations until activation so a failed swap can restore the old bindings without rerunning the plugin.
export class Bindings {
  private readonly registrations = new Set<{ install: () => () => void; remove?: () => void }>()
  private state: 'preparing' | 'attached' | 'detached' | 'closed' = 'preparing'
  readonly hooks: Hooks

  constructor(target: Hooks, order: HookScope) {
    const scoped = (scope?: HookScope) => ({ ...scope, ...order })
    const add = (install: () => () => void) => {
      if (this.state !== 'preparing') throw new Error('Register plugin hooks during activation.')
      const item: { install: () => () => void; remove?: () => void } = { install }
      this.registrations.add(item)
      return () => {
        if (this.registrations.delete(item)) item.remove?.()
      }
    }
    const hooks: Hooks = {
      on: (id, fn, scope) => add(() => target.on(id, fn, scoped(scope))),
      use: (id, fn, scope) => add(() => target.use(id, fn, scoped(scope))),
      transformInput: (fn, scope) => add(() => target.transformInput(fn, scoped(scope))),
      transformReply: (fn, scope) => add(() => target.transformReply(fn, scoped(scope))),
      addPrompt: (id, fn, scope) => add(() => target.addPrompt(id, fn, scoped(scope))),
      addAsyncPrompt: (id, fn, scope) => add(() => target.addAsyncPrompt(id, fn, scoped(scope))),
      registerProgram: (id, fn, scope) => add(() => target.registerProgram(id, fn, scoped(scope))),
      registerCommand: (id, fn, scope) => add(() => target.registerCommand(id, fn, scoped(scope))),
      registerTool: (fn, scope) => add(() => target.registerTool(fn, scoped(scope))),
      registerMacro: (id, fn, scope) => add(() => target.registerMacro(id, fn, scoped(scope))),
      registerTokenCounter: (...args) => add(() => target.registerTokenCounter(...args)),
    }
    this.hooks = Object.freeze(hooks)
  }
  attach() {
    if (this.state !== 'preparing' && this.state !== 'detached') throw new Error('Cannot attach these plugin hooks.')
    this.state = 'attached'
    try {
      for (const entry of this.registrations) entry.remove = entry.install()
    } catch (e) {
      this.detach()
      throw e
    }
  }
  detach() {
    for (const entry of this.registrations) {
      entry.remove?.()
      entry.remove = undefined
    }
    this.state = 'detached'
  }
  close() {
    this.detach()
    this.registrations.clear()
    this.state = 'closed'
  }
}
