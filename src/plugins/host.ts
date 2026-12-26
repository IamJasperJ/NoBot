import {
  type PluginChange,
  type PluginManifest,
  type PluginValues,
  type PluginView,
  pluginChange,
  pluginManifest,
  resolveValues,
} from '../../shared/plugins.ts'
import type { ChatCursor, ChatStore } from '../chats/store.ts'
import type { Hooks } from '../hooks/bus.ts'
import { Conflict, DomainError, type Translator } from '../i18n/index.ts'
import { logFailure } from '../runtime/log.ts'
import { type ActionHandler, Actions } from './actions.ts'
import { Bindings } from './bindings.ts'
import type { DiscoveryIssue } from './directory.ts'
import { pluginTask } from './task.ts'

export interface PluginContext {
  readonly hooks: Hooks
  readonly saveImage: (data: Uint8Array) => string
  readonly action: (id: string, handler: ActionHandler) => void
  readonly config: Readonly<PluginValues>
  readonly signal: AbortSignal
}
export interface PluginModule {
  activate(context: PluginContext): void | Promise<void>
}
export type PluginLoader = () => PluginModule | Promise<PluginModule>
interface Instance {
  actions: Actions
  bindings: Bindings
  lifetime: AbortController
}
interface Entry {
  manifest: PluginManifest
  load: PluginLoader
  state: PluginChange
  instance?: Instance
  error?: DomainError
}

export class PluginHost {
  issues: DiscoveryIssue[] = []
  private readonly store: ChatStore
  private readonly t: Translator
  private readonly pendingRuns: () => Promise<void>[]
  private readonly entries = new Map<string, Entry>()
  private readonly changes = new Map<string, Promise<void>>()
  private readonly closing = new AbortController()

  constructor(store: ChatStore, t: Translator, pendingRuns: () => Promise<void>[]) {
    this.store = store
    this.t = t
    this.pendingRuns = pendingRuns
  }

  async register(source: unknown, load: PluginLoader) {
    if (this.closing.signal.aborted) throw new Conflict('PLUGIN_BUSY')
    const parsed = pluginManifest.safeParse(source)
    if (!parsed.success) throw new DomainError('PLUGIN_INVALID')
    const manifest = parsed.data
    const { id, settings } = manifest
    if (this.entries.has(id)) throw new Conflict('PLUGIN_DUPLICATE')
    const state = this.store.pluginSettings.read(id)
    const values = resolveValues(settings, state.values)
    const entry: Entry = { manifest, load, state: { ...state, values: values ?? state.values } }
    this.entries.set(id, entry)
    if (!values) entry.error = new DomainError('PLUGIN_CONFIG')
    else if (state.enabled) {
      try {
        await this.install(entry, entry.state, false)
      } catch (error) {
        entry.error = error instanceof DomainError ? error : new DomainError('PLUGIN_FAILED')
      }
    }
  }

  private view(entry: Entry): PluginView {
    return { ...entry.manifest, ...entry.state, active: !!entry.instance, error: entry.error && this.t(entry.error) }
  }
  list() {
    return Array.from(this.entries.values(), (e) => this.view(e))
  }

  async execute(id: string, action: string, chat: ChatCursor, messageId: number | undefined, signal: AbortSignal) {
    const entry = this.entries.get(id)
    if (!entry?.instance || this.closing.signal.aborted) throw new DomainError('PLUGIN_ACTION_INVALID')
    const message = messageId === undefined ? undefined : this.store.timeline.actionMessage(chat, messageId)
    return entry.instance.actions.execute(id, action, chat, message, signal)
  }

  async update(id: string, raw: PluginChange) {
    const entry = this.entries.get(id)
    if (!entry) throw new DomainError('PLUGIN_NOT_FOUND')
    const input = pluginChange.parse(raw)
    if (entry.state.revision !== input.revision) throw new Conflict('PLUGIN_SETTINGS_CONFLICT')
    const values = resolveValues(entry.manifest.settings, input.values)
    if (!values) throw new DomainError('PLUGIN_CONFIG')
    await this.install(entry, { ...input, values }, true)
    return this.view(entry)
  }

  private async install(entry: Entry, state: PluginChange, persist: boolean) {
    const id = entry.manifest.id
    if (this.closing.signal.aborted || this.changes.has(id)) throw new Conflict('PLUGIN_BUSY')
    const task = Promise.resolve().then(() => this.replace(entry, state, persist))
    this.changes.set(id, task)
    try {
      await task
    } finally {
      this.changes.delete(id)
    }
  }

  private async replace(entry: Entry, { enabled, values, revision }: PluginChange, persist: boolean) {
    const id = entry.manifest.id
    const old = entry.instance
    const next = enabled
      ? {
          actions: new Actions(entry.manifest.actions),
          bindings: new Bindings(this.store.hooks.api),
          lifetime: new AbortController(),
        }
      : undefined
    try {
      if (next) {
        await pluginTask(this.closing.signal, 10000, async (signal) => {
          const module = await entry.load()
          signal.throwIfAborted()
          await module.activate({
            hooks: next.bindings.hooks,
            saveImage: (data) => {
              next.lifetime.signal.throwIfAborted()
              return this.store.images.add(Buffer.from(data.buffer, data.byteOffset, data.byteLength))
            },
            action: next.actions.register,
            signal: next.lifetime.signal,
            config: Object.freeze({ ...values }),
          })
        })
        next.actions.check()
      }
      if (this.closing.signal.aborted) throw new Conflict('PLUGIN_BUSY')
      // Keep the old plugin active during setup. Swap bindings and persist settings without yielding.
      old?.bindings.detach()
      try {
        next?.bindings.attach()
        if (persist) entry.state = this.store.pluginSettings.write(id, revision, { enabled, values })
      } catch (e) {
        next?.bindings.detach()
        old?.bindings.attach()
        throw e
      }
      entry.instance = next
      entry.error = undefined
    } catch (e) {
      next?.actions.close()
      next?.bindings.close()
      next?.lifetime.abort()
      if (e instanceof Conflict) throw e
      logFailure({ event: 'plugin.failed', stage: 'activate', pluginId: id }, e)
      throw new DomainError('PLUGIN_FAILED')
    }
    if (old) {
      old.actions.close()
      old.bindings.close()
      const running = this.pendingRuns()
      if (running.length) void Promise.allSettled(running).then(() => old.lifetime.abort())
      else old.lifetime.abort()
    }
  }

  async close() {
    this.closing.abort()
    await Promise.allSettled(this.changes.values())
    for (const { instance } of this.entries.values()) {
      instance?.actions.close()
      instance?.bindings.close()
      instance?.lifetime.abort()
    }
    this.entries.clear()
  }
}
