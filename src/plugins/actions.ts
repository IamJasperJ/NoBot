import { type ActionOptions, actionResult, type PluginAction, type PluginActionResult } from '../../shared/plugins.ts'
import type { ChatCursor } from '../chats/store.ts'
import type { Timeline } from '../chats/timeline.ts'
import { DomainError } from '../i18n/index.ts'
import { logFailure } from '../runtime/log.ts'
import type { actionCard } from './image-input.ts'
import type { actionIdentity } from './input.ts'
import { pluginTask } from './task.ts'

type Message = Readonly<ReturnType<Timeline['actionMessage']>>
type Identity = ReturnType<typeof actionIdentity> &
  Pick<ActionOptions, 'source' | 'overrides'> & { card?: ReturnType<typeof actionCard> }
export interface ActionContext extends Identity {
  readonly worldId: number
  readonly chatId: number
  readonly message?: Message
  readonly input?: string
  readonly signal: AbortSignal
}
type Output = string | PluginActionResult
export type ActionHandler = (context: ActionContext) => Output | Promise<Output>

export class Actions {
  private readonly handlers = new Map<string, ActionHandler>()
  private readonly stop = new AbortController()
  private readonly declarations: PluginAction[]
  constructor(actions: PluginAction[]) {
    this.declarations = actions
  }

  register = (id: string, handler: ActionHandler) => {
    if (this.handlers.has(id) || typeof handler !== 'function' || !this.declarations.some((a) => a.id === id))
      throw new DomainError('PLUGIN_ACTION_INVALID')
    this.handlers.set(id, handler)
  }
  check() {
    if (this.handlers.size !== this.declarations.length) throw new DomainError('PLUGIN_ACTION_INVALID')
  }
  close() {
    this.stop.abort()
  }
  async execute(
    pluginId: string,
    id: string,
    chat: ChatCursor,
    message: Message | undefined,
    parent: AbortSignal,
    identity: Identity,
    input?: string,
  ) {
    const placement = message ? 'message' : 'chat'
    const handler = this.handlers.get(id)
    const action = this.declarations.find((a) => a.id === id && a.placement === placement)
    if (!handler || !action || !!action.input !== (input !== undefined)) throw new DomainError('PLUGIN_ACTION_INVALID')
    const caller = AbortSignal.any([parent, this.stop.signal])
    try {
      const output = await pluginTask(caller, action.timeoutMs ?? 30_000, (signal) =>
        handler(
          Object.freeze({
            ...identity,
            worldId: chat.worldId,
            chatId: chat.id,
            message: message && Object.freeze(message),
            input,
            signal,
          }),
        ),
      )
      return actionResult.parse(typeof output === 'string' ? { text: output } : output)
    } catch (error) {
      if (!caller.aborted) logFailure({ event: 'plugin.failed', pluginId, stage: 'action' }, error)
      throw new DomainError('PLUGIN_ACTION_FAILED')
    }
  }
}
