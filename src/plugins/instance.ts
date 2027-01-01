import {
  actionInput,
  type DataPermission,
  type PluginManifest,
  type PluginPanel,
  type PluginPanelInput,
  type PluginValues,
  pluginPanel,
  type ResourceRequest,
  type ResourceResult,
} from '../../shared/plugins.ts'
import type { ChatStore } from '../chats/store.ts'
import { type HookScope, type Hooks, promptCursor } from '../hooks/bus.ts'
import type { HookTool } from '../hooks/tools.ts'
import { DomainError } from '../i18n/index.ts'
import { protectedValues } from '../providers/endpoints.ts'
import type { VariableDocuments } from '../variables/documents.ts'
import { type ActionHandler, Actions } from './actions.ts'
import { Bindings } from './bindings.ts'
import { type ImageInputHandler, imageHistory } from './image-input.ts'
import { PluginMetrics } from './metrics.ts'
import { profileReader } from './profiles.ts'
import { pluginTask } from './task.ts'

type ResourceHandler = (request: ResourceRequest, signal: AbortSignal) => Promise<ResourceResult> | ResourceResult

const contextPermissions: readonly DataPermission[] = [
  'messages.read',
  'context.read',
  'context.write',
  'generation.draft',
]

export type ImageSubmit = (
  plugin: string,
  action: string,
  chatId: number,
  worldId: number,
  actor: string | undefined,
  input: string,
) => void
export interface PluginContext {
  readonly metrics: PluginMetrics
  readonly profiles: ReturnType<typeof profileReader>
  readonly imageInput: (id: string, handler: ImageInputHandler) => void
  readonly imageTool: (action: string, tool: HookTool, scope?: HookScope) => () => void
  readonly imagePrompt: (
    id: string,
    fn: (items: ReturnType<typeof imageHistory>) => string | undefined,
    scope?: HookScope,
  ) => () => void
  readonly variables: ReturnType<VariableDocuments['plugin']>
  readonly panel: (options: PluginPanelInput) => void
  readonly resource: (handler: ResourceHandler) => void
  readonly secret: (key: string) => string | undefined
  readonly hooks: Hooks
  readonly saveImage: (data: Uint8Array) => string
  readonly action: (id: string, handler: ActionHandler) => void
  readonly config: Readonly<PluginValues>
  readonly signal: AbortSignal
}
export interface PluginModule {
  contextAutomation?: boolean
  panelScript?: (name: string) => string
  activate(context: PluginContext): void | Promise<void>
}
export type PluginLoader = () => PluginModule | Promise<PluginModule>
export interface Instance {
  metrics: PluginMetrics
  redact: (text: string) => string
  panel?: PluginPanel & { contextAutomation?: true }
  resource?: ResourceHandler
  inputs: Map<string, ImageInputHandler>
  imageTool?: boolean
  actions: Actions
  bindings: Bindings
  lifetime: AbortController
  interaction: AbortController
}

export function retire(instance: Instance, running: readonly Promise<void>[] = []) {
  instance.interaction.abort()
  instance.actions.close()
  instance.bindings.close()
  if (running.length) void Promise.allSettled(running).then(() => instance.lifetime.abort())
  else instance.lifetime.abort()
}

export async function prepareInstance(
  store: ChatStore,
  manifest: PluginManifest,
  load: PluginLoader,
  values: PluginValues,
  secrets: Map<string, string>,
  parent: AbortSignal,
  order: HookScope,
  submit?: ImageSubmit,
) {
  const instance: Instance = {
    metrics: new PluginMetrics(),
    redact(text) {
      for (const key of protectedValues(secrets.values())) text = text.replaceAll(key, '***')
      return store.catalog.redactKeys(text)
    },
    inputs: new Map(),
    actions: new Actions(manifest.actions),
    bindings: new Bindings(store.hooks.api, { ...order, pluginId: manifest.id }),
    lifetime: new AbortController(),
    interaction: new AbortController(),
  }
  const { signal } = instance.lifetime
  signal.addEventListener('abort', () => secrets.clear(), { once: true })
  let registering = true
  function check() {
    if (!registering || signal.aborted) throw new DomainError('PLUGIN_INVALID')
  }
  try {
    await pluginTask(parent, 10000, async (deadline) => {
      const module = await load()
      deadline.throwIfAborted()
      await module.activate({
        hooks: instance.bindings.hooks,
        metrics: instance.metrics,
        imageInput: (id, handler) => {
          check()
          if (instance.inputs.has(id) || !manifest.actions.some((a) => a.id === id && a.input?.images))
            throw new DomainError('PLUGIN_ACTION_INVALID')
          instance.inputs.set(id, handler)
        },
        imageTool: (action, tool, scope) => {
          check()
          if (!submit || !manifest.actions.some((a) => a.id === action && a.placement === 'chat' && a.input?.images))
            throw new DomainError('PLUGIN_ACTION_INVALID')
          instance.imageTool = true
          return instance.bindings.hooks.registerTool(
            {
              ...tool,
              async execute(input, signal) {
                if (input.chatId === null) return 'Image generation requires a saved chat.'
                const value = actionInput.parse(await tool.execute(input, signal))
                signal.throwIfAborted()
                if (instance.interaction.signal.aborted) return 'This action is no longer active.'
                try {
                  submit(manifest.id, action, input.chatId, input.worldId, input.participantId ?? undefined, value)
                  return 'Image request queued. The chat will display the result automatically.'
                } catch (error) {
                  if (error instanceof DomainError) return error.message
                  throw error
                }
              },
            },
            scope,
          )
        },
        imagePrompt: (id, fn, scope) => {
          check()
          if (!manifest.actions.some((a) => a.input?.images)) throw new DomainError('PLUGIN_ACTION_INVALID')
          return instance.bindings.hooks.addPrompt(
            id,
            ({ [promptCursor]: chat }) => {
              if (!chat) return
              const text = fn(imageHistory(store, chat, manifest.id))
              if (text) return { role: 'assistant', text, placement: 1 }
            },
            scope,
          )
        },
        signal,
        config: Object.freeze({ ...values }),
        profiles: profileReader(store.pluginSettings, manifest, signal),
        variables: store.variables.documents.plugin(manifest.id, signal),
        secret: (name) => secrets.get(name),
        saveImage: (data) => {
          signal.throwIfAborted()
          return store.images.add(Buffer.from(data.buffer, data.byteOffset, data.byteLength), true)
        },
        action: (id, handler) => {
          check()
          instance.actions.register(id, handler)
        },
        resource: (handler) => {
          check()
          if (!manifest.resources || instance.resource || typeof handler !== 'function')
            throw new DomainError('PLUGIN_INVALID')
          instance.resource = handler
        },
        panel: (input) => {
          check()
          const result = pluginPanel.safeParse(input)
          if (
            instance.panel ||
            !result.success ||
            !result.data.fields.every((key) => manifest.settings.some((f) => f.key === key && f.type !== 'secret'))
          )
            throw new DomainError('PLUGIN_INVALID')
          const panel = result.data
          if (panel.entry) {
            if (!manifest.assets?.includes(panel.entry) || !module.panelScript) throw new DomainError('PLUGIN_INVALID')
            // Keep the browser bundle out of the guest VM and the plugin catalog. Capture it once per revision.
            const script = module.panelScript(panel.entry)
            const source = JSON.stringify(
              panel.permissions?.length ? `await NoBot.initialize()\n${script}` : script,
            ).replaceAll('<', '\\u003c')
            panel.html += `<script type="module">const entry=document.createElement('script');entry.type='module';entry.textContent=${source};document.body.append(entry)</script>`
          }
          instance.panel = panel
        },
      })
      // Recheck the panel on every activation, including configuration changes and startup.
      if (module.contextAutomation) {
        const panel = instance.panel
        if (
          panel?.presentation !== 'panel' ||
          panel.entry ||
          panel.start ||
          panel.filters?.length ||
          panel.events?.length ||
          !panel.permissions?.length ||
          panel.permissions.some((op) => !contextPermissions.includes(op))
        )
          throw new DomainError('PLUGIN_CAPABILITY_DENIED')
        panel.contextAutomation = true
      }
    })
    // The host owns profiles. Only plugin-backed resource operations need a handler.
    const resources = manifest.resources
    if ((resources?.document || resources?.discover || resources?.inspect) && !instance.resource)
      throw new DomainError('PLUGIN_INVALID')
    instance.actions.check()
    return instance
  } catch (error) {
    retire(instance)
    throw error
  } finally {
    registering = false
  }
}
