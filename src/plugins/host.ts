import type { z } from 'zod'
import { type imageTrigger, triggerResult } from '../../shared/image-input.ts'
import { fieldError, invalidFields, mutatesDocument, referencesDocument } from '../../shared/plugin-form.ts'
import {
  type ActionOptions,
  type InputSource,
  missingCapabilities,
  type PluginChange,
  type PluginManifest,
  type PluginUpdate,
  type PluginValues,
  type PluginView,
  pluginManifest,
  type ResourceRequest,
  resourceResult,
  settingValues,
  visibleSetting,
} from '../../shared/plugins.ts'
import type { ChatCursor, ChatStore } from '../chats/store.ts'
import type { HookScope } from '../hooks/bus.ts'
import { Conflict, DomainError, type Translator } from '../i18n/index.ts'
import { logFailure } from '../runtime/log.ts'
import type { SecretUpdate } from '../storage/plugin-settings.ts'
import { checkOverrides, configuration, configurationError, secretBindings, secretSnapshot } from './configuration.ts'
import type { DiscoveryIssue } from './directory.ts'
import { actionCard, type Preparation, prepareImageInput } from './image-input.ts'
import { actionIdentity, actionScope, rewriteInput, sourceText } from './input.ts'
import { type ImageSubmit, type Instance, type PluginLoader, prepareInstance, retire } from './instance.ts'
import { profileAccess } from './profiles.ts'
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
  submitImage?: ImageSubmit
  private readonly store: ChatStore
  private readonly t: Translator
  private readonly pendingRuns: () => Promise<void>[]
  private readonly entries = new Map<string, Entry>()
  private readonly changes = new Map<string, Promise<unknown>>()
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
    if (missingCapabilities(manifest).length) throw new DomainError('PLUGIN_INVALID')
    const { id, settings } = manifest
    if (this.entries.has(id)) throw new Conflict('PLUGIN_DUPLICATE')
    const state = this.store.pluginSettings.read(id)
    // Retired fields no longer affect activation. A public value becoming a secret still needs review.
    const values = settingValues(settings, state.values)
    const needsReview = settings.some((field) => field.type === 'secret' && Object.hasOwn(state.values, field.key))
    const entry: Entry = { direct, manifest, load, state: { ...state, values } }
    this.entries.set(id, entry)
    if (needsReview || invalidFields(settings, values).length) entry.error = configurationError(settings, values)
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
      ...(entry.instance?.imageTool && { imageTool: true }),
      active: !!entry.instance,
      error: entry.error && this.t(entry.error),
      ...(secrets.length > 0 && { secrets }),
      ...(panel && {
        panel: {
          title: panel.title,
          ...(panel.subscriptions && { subscriptions: panel.subscriptions }),
          ...(panel.sidebar && { sidebar: true }),
          ...(panel.api && { api: panel.api }),
          fields: panel.fields,
          presentation: panel.presentation,
          ...(panel.entry && { entry: panel.entry }),
          ...(entry.direct && { direct: true, start: panel.start }),
          ...(panel.contextAutomation && { contextAutomation: true }),
          ...(panel.displaySources && { displaySources: panel.displaySources }),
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
  active(id: string) {
    const entry = this.entries.get(id)
    if (!entry?.instance) throw new DomainError('PLUGIN_ACTION_INVALID')
    return {
      ...entry.manifest,
      ...entry.state,
      imageTool: entry.instance.imageTool,
      signal: entry.instance.interaction.signal,
    }
  }
  timings(id: string) {
    const entry = this.entries.get(id)
    if (!entry) throw new DomainError('PLUGIN_NOT_FOUND')
    return { revision: entry.state.revision, stages: entry.instance?.metrics.snapshot() ?? [] }
  }
  list() {
    return Array.from(this.entries.values(), (e) => this.view(e))
  }

  profiles(id: string) {
    const manifest = this.entries.get(id)?.manifest
    if (!manifest) throw new DomainError('PLUGIN_ACTION_INVALID')
    return profileAccess(this.store.pluginSettings, manifest)
  }

  async resource(id: string, request: ResourceRequest, parent: AbortSignal) {
    const entry = this.entries.get(id)
    const handler = entry?.instance?.resource
    const scope = entry?.manifest.resources
    const allowed =
      request.op === 'discover' ? scope?.discover : request.op === 'inspect' ? scope?.inspect : scope?.document
    if (!handler || !entry?.instance || !allowed) throw new DomainError('PLUGIN_ACTION_INVALID')
    const group = request.op === 'discover' ? scope?.discovery?.find((g) => g.id === request.group) : undefined
    if (
      request.op === 'discover' &&
      (request.group !== undefined || request.values !== undefined || request.revision !== undefined)
    ) {
      if (!group) throw new DomainError('PLUGIN_CONFIG')
      if (request.revision !== entry.state.revision) throw new Conflict('PLUGIN_SETTINGS_CONFLICT')
      const values = { ...entry.state.values, ...request.values }
      for (const key of Object.keys(request.values ?? {})) {
        const field = entry.manifest.settings.find((f) => f.key === key)
        if (!group.inputs?.includes(key) || !field || fieldError(field, values)) throw new DomainError('PLUGIN_CONFIG')
      }
    }
    if ('name' in request && scope?.file) {
      const suffix = scope.file.extension.toLowerCase()
      for (const name of request.op === 'rename' ? [request.name, request.previous] : [request.name]) {
        if (!name.toLowerCase().endsWith(suffix) || /[/\\\p{Cc}]/u.test(name)) throw new DomainError('PLUGIN_CONFIG')
      }
    }
    const source = request.op === 'rename' ? request.previous : request.op === 'remove' ? request.name : undefined
    if (source && scope?.document && referencesDocument(entry.state.values[scope.document], source))
      throw new Conflict('PLUGIN_DOCUMENT_IN_USE')
    const caller = AbortSignal.any([parent, entry.instance.interaction.signal, this.closing.signal])
    const execute = async () => {
      try {
        const result = resourceResult.parse(await pluginTask(caller, 60_000, (signal) => handler(request, signal)))
        if (group && result.choices && Object.keys(result.choices).some((k) => !group.keys.includes(k)))
          throw new DomainError('PLUGIN_RESOURCE_FAILED')
        return result
      } catch {
        throw new DomainError('PLUGIN_RESOURCE_FAILED')
      }
    }
    return mutatesDocument(request) ? this.exclusive(id, execute) : execute()
  }

  async trigger(id: string, action: string, data: z.infer<typeof imageTrigger>, parent: AbortSignal) {
    const entry = this.entries.get(id)
    const handler = entry?.instance?.inputs.get(action)
    const spec = entry?.manifest.actions.find((a) => a.id === action && a.placement === 'chat')?.input
    if (!entry?.instance || !handler || !spec?.images) throw new DomainError('PLUGIN_ACTION_INVALID')
    if (
      data.command
        ? !spec.commands?.includes(data.command)
        : !spec.intercept || !visibleSetting({ when: spec.intercept }, entry.state.values, entry.manifest.settings)
    )
      throw new DomainError('PLUGIN_ACTION_INVALID')
    const caller = AbortSignal.any([parent, entry.instance.interaction.signal])
    const result = triggerResult.parse(
      await pluginTask(caller, 10000, (signal) =>
        handler({ stage: 'trigger', ...data, settings: entry.manifest.settings }, signal),
      ),
    )
    if (result.kind === 'settings') {
      if (!data.command) throw new DomainError('PLUGIN_ACTION_INVALID')
      checkOverrides(entry.manifest.settings, entry.state.values, spec.commandSettings, result.patch)
    }
    if (result.kind === 'generate')
      checkOverrides(entry.manifest.settings, entry.state.values, spec.overrides, result.overrides)
    return result
  }

  async plan(
    id: string,
    action: string,
    chat: ChatCursor,
    messageId: number | undefined,
    request: Preparation,
    parent: AbortSignal,
    progress?: (text: string) => void,
  ) {
    const entry = this.entries.get(id)
    const handler = entry?.instance?.inputs.get(action)
    const spec = entry?.manifest.actions.find(
      (a) => a.id === action && a.placement === (messageId ? 'message' : 'chat'),
    )?.input
    if (!entry?.instance || !spec?.images) throw new DomainError('PLUGIN_ACTION_INVALID')
    if (!handler) return
    const { values } = entry.state
    const validate = (overrides?: PluginValues) =>
      checkOverrides(entry.manifest.settings, values, spec.overrides, overrides)
    validate(request.overrides)
    const { redact } = entry.instance
    const key = spec.avatarSetting
    const allowAvatar =
      !!key &&
      (entry.state.values[key] === true || (request.origin === 'command' && request.parameters?.[key] === true))
    const caller = AbortSignal.any([parent, entry.instance.interaction.signal, this.closing.signal])
    return pluginTask(caller, 120000, (signal) =>
      prepareImageInput(this.store, chat, messageId, spec, handler, request, signal, {
        allowAvatar,
        validate,
        redact,
        progress,
      }),
    )
  }

  async prepare(
    id: string,
    action: string,
    chat: ChatCursor,
    messageId: number | undefined,
    parent: AbortSignal,
    actor: string | undefined,
    request: { source: InputSource } | { rewrite: string; mode?: InputSource },
  ) {
    const entry = this.entries.get(id)
    const placement = messageId === undefined ? 'chat' : 'message'
    const input = entry?.manifest.actions.find((a) => a.id === action && a.placement === placement)?.input
    if (!entry?.instance || !input || this.closing.signal.aborted) throw new DomainError('PLUGIN_ACTION_INVALID')
    const scope = actionScope(this.store, chat, messageId)
    if ('source' in request && input.sources?.includes(request.source))
      return sourceText(this.store, scope, request.source, actor)
    if ('rewrite' in request && input.rewrite) {
      const caller = AbortSignal.any([parent, entry.instance.interaction.signal, this.closing.signal])
      const custom = input.rewriteField ? entry.state.values[input.rewriteField] : undefined
      const instruction = typeof custom === 'string' && custom.trim() ? custom.trim() : input.rewrite
      try {
        if (entry.instance.inputs.has(action)) {
          const plan = await this.plan(
            id,
            action,
            chat,
            messageId,
            { manual: true, value: request.rewrite, source: request.mode, actor },
            parent,
          )
          if (!plan) throw new DomainError('PLUGIN_ACTION_INVALID')
          return plan.value
        }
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
    if (source && !enabled?.sources?.includes(source)) throw new DomainError('PLUGIN_ACTION_INVALID')
    checkOverrides(entry.manifest.settings, entry.state.values, enabled?.overrides, options.overrides)
    const identity = {
      ...actionIdentity(this.store, message ? { ...chat, leaf: message.id } : chat, actor, avatars),
      ...(enabled?.cardExtension && { card: actionCard(this.store, chat, actor, enabled.cardExtension) }),
      source,
      overrides: Object.freeze(overrides),
    }
    const { actions, redact } = entry.instance
    const result = await actions.execute(id, action, chat, message, signal, identity, input)
    if ('generationText' in result && result.generationText) result.generationText = redact(result.generationText)
    return result
  }

  async update(id: string, raw: PluginUpdate) {
    const entry = this.entries.get(id)
    if (!entry) throw new DomainError('PLUGIN_NOT_FOUND')
    const { state, changes } = configuration(entry.manifest, entry.state, raw)
    await this.install(entry, state, true, changes)
    return this.view(entry)
  }

  private install(entry: Entry, state: PluginChange, persist: boolean, secrets: readonly SecretUpdate[] = []) {
    return this.exclusive(entry.manifest.id, () => this.replace(entry, state, persist, secrets))
  }

  // A file mutation and a configuration swap must not invalidate each other's checks.
  private async exclusive<T>(id: string, run: () => Promise<T>) {
    if (this.closing.signal.aborted || this.changes.has(id)) throw new Conflict('PLUGIN_BUSY')
    const task = Promise.resolve().then(run)
    this.changes.set(id, task)
    try {
      return await task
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
          this.submitImage,
        )
      }
      if (this.closing.signal.aborted) throw new Conflict('PLUGIN_BUSY')
      if (next?.panel?.displaySources && !entry.direct) throw new DomainError('PLUGIN_CAPABILITY_DENIED')
      if (
        entry.direct &&
        next?.panel?.start === 'preset' &&
        Array.from(this.entries.values()).some(
          (other) => other !== entry && other.direct && other.instance?.panel?.start === 'preset',
        )
      )
        throw new Conflict('PLUGIN_PRESET_OWNER')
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
      if (next?.panel?.displaySources)
        this.store.timeline.bindDisplay(next.panel.displaySources, next.interaction.signal)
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
