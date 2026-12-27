import {
  type ActionOptions,
  type InputSource,
  type PluginChange,
  type PluginManifest,
  type PluginUpdate,
  type PluginView,
  pluginManifest,
  type ResourceRequest,
  resolveValues,
  resourceResult,
} from '../../shared/plugins.ts'
import type { ChatCursor, ChatStore } from '../chats/store.ts'
import type { HookScope } from '../hooks/bus.ts'
import { Conflict, DomainError, type Translator } from '../i18n/index.ts'
import { logFailure } from '../runtime/log.ts'
import type { SecretUpdate } from '../storage/plugin-settings.ts'
import { configuration, secretBindings, secretSnapshot } from './configuration.ts'
import type { DiscoveryIssue } from './directory.ts'
import { actionIdentity, rewriteInput, sourceText } from './input.ts'
import { type Instance, type PluginLoader, prepareInstance, retire } from './instance.ts'
import { pluginTask } from './task.ts'

interface Entry {
  direct: boolean
  order?: HookScope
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

  async register(source: unknown, load: PluginLoader, direct = false) {
    if (this.closing.signal.aborted) throw new Conflict('PLUGIN_BUSY')
    const parsed = pluginManifest.safeParse(source)
    if (!parsed.success) throw new DomainError('PLUGIN_INVALID')
    const manifest = parsed.data
    const { id, settings } = manifest
    if (this.entries.has(id)) throw new Conflict('PLUGIN_DUPLICATE')
    const state = this.store.pluginSettings.read(id)
    // Retired fields no longer affect activation. A public value becoming a secret still needs review.
    const saved = Object.fromEntries(
      settings.flatMap((field) =>
        field.type !== 'secret' && Object.hasOwn(state.values, field.key)
          ? [[field.key, state.values[field.key]!]]
          : [],
      ),
    )
    const needsReview = settings.some((field) => field.type === 'secret' && Object.hasOwn(state.values, field.key))
    const values = needsReview ? undefined : resolveValues(settings, saved)
    const entry: Entry = { direct, manifest, load, state: { ...state, values: values ?? saved } }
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
    const panel = entry.instance?.panel
    const secrets = this.store.pluginSettings.configuredSecrets(
      entry.manifest.id,
      secretBindings(entry.manifest, entry.state.values),
    )
    return {
      ...entry.manifest,
      ...entry.state,
      active: !!entry.instance,
      error: entry.error && this.t(entry.error),
      ...(secrets.length > 0 && { secrets }),
      ...(panel && {
        panel: {
          title: panel.title,
          fields: panel.fields,
          ...(entry.direct && { direct: true, start: panel.start }),
          ...(panel.filters && { filters: panel.filters }),
          ...(panel.events && { events: panel.events }),
          ...(panel.permissions && { permissions: panel.permissions }),
        },
      }),
    }
  }

  surface(id: string, revision: number) {
    const entry = this.entries.get(id)
    if (!entry?.instance?.panel) throw new DomainError('PLUGIN_ACTION_INVALID')
    if (entry.state.revision !== revision) throw new Conflict('PLUGIN_SETTINGS_CONFLICT')
    return { panel: entry.instance.panel, signal: entry.instance.interaction.signal, direct: entry.direct }
  }
  panel(id: string, revision: number) {
    return this.surface(id, revision).panel.html
  }
  list() {
    return Array.from(this.entries.values(), (e) => this.view(e))
  }

  async resource(id: string, request: ResourceRequest, parent: AbortSignal) {
    const entry = this.entries.get(id)
    const handler = entry?.instance?.resource
    const scope = entry?.manifest.resources
    const allowed =
      request.op === 'discover' ? scope?.discover : request.op === 'inspect' ? scope?.inspect : scope?.document
    if (!handler || !entry?.instance || !allowed) throw new DomainError('PLUGIN_ACTION_INVALID')
    const caller = AbortSignal.any([parent, entry.instance.interaction.signal, this.closing.signal])
    try {
      return resourceResult.parse(await pluginTask(caller, 60_000, (signal) => handler(request, signal)))
    } catch {
      throw new DomainError('PLUGIN_RESOURCE_FAILED')
    }
  }

  async prepare(
    id: string,
    action: string,
    chat: ChatCursor,
    messageId: number | undefined,
    parent: AbortSignal,
    actor: string | undefined,
    request: { source: InputSource } | { rewrite: string },
  ) {
    const entry = this.entries.get(id)
    const placement = messageId === undefined ? 'chat' : 'message'
    const input = entry?.manifest.actions.find((a) => a.id === action && a.placement === placement)?.input
    if (!entry?.instance || !input || this.closing.signal.aborted) throw new DomainError('PLUGIN_ACTION_INVALID')
    if (messageId !== undefined) this.store.timeline.actionMessage(chat, messageId)
    if ('source' in request && input.sources?.includes(request.source))
      return sourceText(this.store, chat, request.source, actor)
    if ('rewrite' in request && input.rewrite) {
      const caller = AbortSignal.any([parent, entry.instance.interaction.signal, this.closing.signal])
      const custom = input.rewriteField ? entry.state.values[input.rewriteField] : undefined
      const instruction = typeof custom === 'string' && custom.trim() ? custom.trim() : input.rewrite
      try {
        return await pluginTask(caller, 120000, (signal) =>
          rewriteInput(this.store, chat, request.rewrite, instruction, signal),
        )
      } catch (error) {
        if (error instanceof DomainError) throw error
        throw new DomainError('PLUGIN_REWRITE_FAILED')
      }
    }
    throw new DomainError('PLUGIN_ACTION_INVALID')
  }

  async execute(
    id: string,
    action: string,
    chat: ChatCursor,
    messageId: number | undefined,
    signal: AbortSignal,
    input?: string,
    options: ActionOptions = {},
  ) {
    const { actor, avatars, source, overrides = {} } = options
    const entry = this.entries.get(id)
    if (!entry?.instance || this.closing.signal.aborted) throw new DomainError('PLUGIN_ACTION_INVALID')
    const message = messageId === undefined ? undefined : this.store.timeline.actionMessage(chat, messageId)
    const enabled = entry.manifest.actions.find((a) => a.id === action)?.input
    if ((avatars && !enabled?.avatars) || (actor && !enabled?.sources && !enabled?.avatars))
      throw new DomainError('PLUGIN_ACTION_INVALID')
    const allowed = enabled?.overrides ?? []
    if (
      (source && !enabled?.sources?.includes(source)) ||
      Object.keys(overrides).some((k) => !allowed.includes(k)) ||
      !resolveValues(entry.manifest.settings, overrides)
    )
      throw new DomainError('PLUGIN_ACTION_INVALID')
    const identity = {
      ...actionIdentity(this.store, chat, actor, avatars),
      source,
      overrides: Object.freeze(overrides),
    }
    return entry.instance.actions.execute(id, action, chat, message, signal, identity, input)
  }

  async update(id: string, raw: PluginUpdate) {
    const entry = this.entries.get(id)
    if (!entry) throw new DomainError('PLUGIN_NOT_FOUND')
    const { state, changes } = configuration(entry.manifest, entry.state, raw)
    await this.install(entry, state, true, changes)
    return this.view(entry)
  }

  private async install(entry: Entry, state: PluginChange, persist: boolean, secrets: readonly SecretUpdate[] = []) {
    const id = entry.manifest.id
    if (this.closing.signal.aborted || this.changes.has(id)) throw new Conflict('PLUGIN_BUSY')
    const task = Promise.resolve().then(() => this.replace(entry, state, persist, secrets))
    this.changes.set(id, task)
    try {
      await task
    } finally {
      this.changes.delete(id)
    }
  }

  private async replace(
    entry: Entry,
    { enabled, values, revision }: PluginChange,
    persist: boolean,
    secrets: readonly SecretUpdate[] = [],
  ) {
    const id = entry.manifest.id
    const old = entry.instance
    let next: Instance | undefined
    try {
      if (enabled) {
        entry.order ??= this.store.hooks.reserveGroup()
        const keys = secretSnapshot(this.store.pluginSettings, entry.manifest, values, secrets)
        next = await prepareInstance(
          this.store,
          entry.manifest,
          entry.load,
          values,
          keys,
          this.closing.signal,
          entry.order,
        )
      }
      if (this.closing.signal.aborted) throw new Conflict('PLUGIN_BUSY')
      // Keep the old plugin active during setup. Swap bindings and persist settings without yielding.
      old?.bindings.detach()
      try {
        next?.bindings.attach()
        if (persist) {
          entry.state = this.store.pluginSettings.write(id, revision, { enabled, values }, secrets)
        }
      } catch (e) {
        next?.bindings.detach()
        old?.bindings.attach()
        throw e
      }
      entry.instance = next
      entry.error = undefined
    } catch (e) {
      if (next) retire(next)
      if (e instanceof Conflict) throw e
      logFailure({ event: 'plugin.failed', stage: 'activate', pluginId: id }, e)
      if (e instanceof DomainError && e.code === 'PLUGIN_CAPABILITY_DENIED') throw e
      throw new DomainError('PLUGIN_FAILED')
    }
    if (old) retire(old, this.pendingRuns())
  }

  async close() {
    this.closing.abort()
    await Promise.allSettled(this.changes.values())
    for (const { instance } of this.entries.values()) if (instance) retire(instance)
    this.entries.clear()
  }
}
