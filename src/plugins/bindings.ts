import type { Hooks } from '../hooks/bus.ts'

// Stage declarations until activation so a failed swap can restore the old bindings without rerunning the plugin.
export class Bindings {
  private readonly registrations = new Set<{ install: () => () => void; remove?: () => void }>()
  private state: 'preparing' | 'attached' | 'detached' | 'closed' = 'preparing'
  readonly hooks: Hooks

  constructor(target: Hooks) {
    const add = (install: () => () => void) => {
      if (this.state !== 'preparing') throw new Error('Register plugin hooks during activation.')
      const item: { install: () => () => void; remove?: () => void } = { install }
      this.registrations.add(item)
      return () => {
        if (this.registrations.delete(item)) item.remove?.()
      }
    }
    const hooks: Hooks = {
      on: (...args) => add(() => target.on(...args)),
      use: (...args) => add(() => target.use(...args)),
      transformInput: (...args) => add(() => target.transformInput(...args)),
      transformReply: (...args) => add(() => target.transformReply(...args)),
      addPrompt: (...args) => add(() => target.addPrompt(...args)),
      addAsyncPrompt: (...args) => add(() => target.addAsyncPrompt(...args)),
      registerCommand: (...args) => add(() => target.registerCommand(...args)),
      registerTool: (...args) => add(() => target.registerTool(...args)),
      registerMacro: (...args) => add(() => target.registerMacro(...args)),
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
