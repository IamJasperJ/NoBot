import {
  type PluginManifest,
  type PluginPanel,
  type PluginValues,
  pluginPanel,
  type ResourceRequest,
  type ResourceResult,
} from '../../shared/plugins.ts'
import type { ChatStore } from '../chats/store.ts'
import type { HookScope, Hooks } from '../hooks/bus.ts'
import { DomainError } from '../i18n/index.ts'
import type { VariableDocuments } from '../variables/documents.ts'
import { type ActionHandler, Actions } from './actions.ts'
import { Bindings } from './bindings.ts'
import { pluginTask } from './task.ts'

type ResourceHandler = (request: ResourceRequest, signal: AbortSignal) => Promise<ResourceResult> | ResourceResult

export interface PluginContext {
  readonly variables: ReturnType<VariableDocuments['plugin']>
  readonly panel: (
    options: Pick<PluginPanel, 'title' | 'html' | 'events' | 'permissions' | 'filters' | 'start'> & {
      fields?: string[]
    },
  ) => void
  readonly resource: (handler: ResourceHandler) => void
  readonly secret: (key: string) => string | undefined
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
export interface Instance {
  panel?: PluginPanel
  resource?: ResourceHandler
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
) {
  const instance: Instance = {
    actions: new Actions(manifest.actions),
    bindings: new Bindings(store.hooks.api, order),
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
        signal,
        config: Object.freeze({ ...values }),
        variables: store.variables.documents.plugin(manifest.id, signal),
        secret: (name) => secrets.get(name),
        saveImage: (data) => {
          signal.throwIfAborted()
          return store.images.add(Buffer.from(data.buffer, data.byteOffset, data.byteLength))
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
          instance.panel = result.data
        },
      })
    })
    if (manifest.resources && !instance.resource) throw new DomainError('PLUGIN_INVALID')
    instance.actions.check()
    return instance
  } catch (error) {
    retire(instance)
    throw error
  } finally {
    registering = false
  }
}
