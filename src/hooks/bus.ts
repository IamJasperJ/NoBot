import type { DatabaseSync } from 'node:sqlite'
import type { Operation } from '../../shared/generation.ts'
import type { ChatCursor } from '../chats/store.ts'
import { DomainError } from '../i18n/index.ts'
import { builtinCommands } from '../play/commands.ts'
import type { MessageKind } from '../play/schema.ts'
import type { Trigger } from '../prompt/preset.ts'
import { TokenCounters } from '../prompt/token-counter.ts'
import { logFailure } from '../runtime/log.ts'
import { afterCommit } from '../storage/database.ts'
import type { DataEvents } from './data-events.ts'
import { type Entries, HookFlow } from './flow.ts'
import {
  applies,
  type NamedStage,
  priority,
  type Registration,
  type Stage,
  type Stages,
  subscribe,
  type Target,
  type Unsubscribe,
} from './stages.ts'
import { defineTool, type HookTool } from './tools.ts'

export type { PromptContribution, Stages } from './stages.ts'

const position = Symbol('hook group order')
export interface HookScope {
  [position]?: number
  // Assigned by the host. Guest scopes cannot choose a storage owner.
  pluginId?: string
  worldId?: number
  chatId?: number
  characterId?: string
  signal?: AbortSignal
  priority?: number
  timeoutMs?: number
}

type ProgramName = string | { name: string; example: string }

interface ChatTarget {
  worldId: number
  chatId: number | null
}

interface StoredChat extends ChatTarget {
  chatId: number
}

export type Navigation = {
  revision: number
  kind: 'branch' | 'alternative' | 'checkpointOpened' | 'greeting' | 'regenerated'
}
export function isNavigation(change: ChatChange): change is Navigation['kind'] {
  return (
    change === 'branch' ||
    change === 'alternative' ||
    change === 'checkpointOpened' ||
    change === 'greeting' ||
    change === 'regenerated'
  )
}
export function changesMediaPath(change: ChatChange) {
  return isNavigation(change) || change === 'messagesRemoved' || change === 'truncated' || change === 'visibility'
}
export type ChatChange =
  | Navigation['kind']
  | 'created'
  | 'imported'
  | 'forked'
  | 'configured'
  | 'participants'
  | 'turn'
  | 'appended'
  | 'extended'
  | 'edited'
  | 'visibility'
  | 'truncated'
  | 'messagesRemoved'
  | 'summary'
  | 'checkpoint'
  | 'deleted'

export interface InputContext extends ChatTarget {
  images?: readonly string[]
  text: string
  preview: boolean
}

export interface SpeakerContext extends ChatTarget {
  characterId: string | null
  participantId: string | null
  index: number
  operation: Trigger
}

export interface ReplyContext extends SpeakerContext {
  text: string
}

// Host adapters need the exact branch being compiled. Symbol keys stay out of guest JSON.
export const promptCursor = Symbol('prompt cursor')
export interface PromptContext extends SpeakerContext {
  readonly [promptCursor]?: Readonly<ChatCursor>
  preview: boolean
  messages: readonly Readonly<{ role: 'user' | 'assistant'; text: string }>[]
}

export type GenerationOutcome = 'completed' | 'cancelled' | 'timeout' | 'limit' | 'failed'
type Run = ChatTarget & { runId: string; operation: Operation['type'] }
type Speaking = SpeakerContext & { runId: string }
type Tool = SpeakerContext & { runId: string; name: string }

export interface HookEvents extends DataEvents {
  'character.changed': {
    worldId: null
    characterId: string
    change: 'created' | 'updated' | 'archived' | 'restored' | 'deleted'
  }
  'world.changed': { worldId: number; change: 'created' | 'updated' | 'deleted' }
  'chat.selected': ChatTarget
  'chat.changed': StoredChat & {
    change: ChatChange
    revision: number
    leaf: number | null
    messageId?: number
    messageIds?: readonly number[]
    sourceChatId?: number
    sourceMessageId?: number
  }
  'message.saved': StoredChat & {
    images?: readonly string[]
    messageId: number
    parentId: number | null
    role: 'user' | 'assistant'
    kind: Exclude<MessageKind, 'comment'>
    characterId: string | null
    text: string
  }
  'generation.started': Run
  'speaker.started': SpeakerContext & { runId: string; count: number }
  'generation.text': Speaking & { text: string; buffered: boolean }
  'speaker.finished': Speaking & { requests: number; toolCalls: number; outcome: GenerationOutcome }
  'request.started': Speaking & { request: number; tokens: number; model: string; tokenSource: string }
  'request.finished': Speaking & {
    request: number
    inputTokens: number
    outputTokens: number
    cacheRead: number
    cacheWrite: number
    stopReason: string
  }
  'lore.activated': Speaking & { keys: readonly string[] }
  'tool.started': Tool
  'tool.finished': Tool & { failed: boolean }
  'generation.finished': Run & { outcome: GenerationOutcome; elapsedMs: number; toolCalls: number }
}

type Listener<K extends keyof HookEvents> = (event: Readonly<HookEvents[K]>) => void

// Observers receive snapshots. Transformations and guards are bound to a single turn.
export interface Hooks {
  on<K extends keyof HookEvents>(name: K, callback: Listener<K>, scope?: HookScope): Unsubscribe
  use<K extends Exclude<Stage, NamedStage>>(stage: K, callback: Stages[K], scope?: HookScope): Unsubscribe
  transformInput(callback: Stages['input'], scope?: Omit<HookScope, 'characterId'>): Unsubscribe
  transformReply(callback: Stages['reply'], scope?: HookScope): Unsubscribe
  addPrompt(id: string, callback: Stages['prompt'], scope?: HookScope): Unsubscribe
  addAsyncPrompt(id: string, callback: Stages['asyncPrompt'], scope?: HookScope): Unsubscribe
  registerMacro(name: string, callback: Stages['macro'], scope?: HookScope): Unsubscribe
  registerProgram(program: ProgramName, callback: Stages['program'], scope?: HookScope): Unsubscribe
  registerCommand(name: string, callback: Stages['command'], scope?: HookScope): Unsubscribe
  registerTool(tool: HookTool, scope?: HookScope): Unsubscribe
  registerTokenCounter: TokenCounters['register']
}

export class HookBus implements Hooks {
  private readonly db: DatabaseSync
  private readonly listeners: { [K in keyof HookEvents]: Set<Registration<Listener<K>>> } = {
    'cast.changed': new Set(),
    'persona.changed': new Set(),
    'atlas.changed': new Set(),
    'lorebook.changed': new Set(),
    'lore.changed': new Set(),
    'preset.changed': new Set(),
    'preset.bound': new Set(),
    'preferences.changed': new Set(),
    'message.starred': new Set(),
    'character.changed': new Set(),
    'world.changed': new Set(),
    'chat.selected': new Set(),
    'chat.changed': new Set(),
    'message.saved': new Set(),
    'generation.started': new Set(),
    'generation.text': new Set(),
    'speaker.finished': new Set(),
    'request.started': new Set(),
    'request.finished': new Set(),
    'lore.activated': new Set(),
    'speaker.started': new Set(),
    'tool.started': new Set(),
    'tool.finished': new Set(),
    'generation.finished': new Set(),
  }
  readonly counters = new TokenCounters()
  readonly registerTokenCounter = this.counters.register.bind(this.counters)
  // A group keeps its place among equal-priority hooks across reconfiguration and rollback.
  private sequence = 0
  reserveGroup(): HookScope {
    return { [position]: this.sequence++ }
  }
  private entries: Entries = {}
  private flow = new HookFlow()

  snapshot() {
    return this.flow
  }

  private register<K extends Stage>(
    stage: K,
    callback: Stages[K],
    scope: HookScope = {},
    id?: string,
    example?: string,
  ) {
    if (
      typeof callback !== 'function' ||
      !Number.isFinite(scope.priority ?? 0) ||
      (scope.timeoutMs !== undefined &&
        (!Number.isInteger(scope.timeoutMs) || scope.timeoutMs < 1 || scope.timeoutMs > 60000))
    )
      throw new DomainError('INVALID_HOOK_RESULT')
    if (scope.signal?.aborted) return () => {}
    const { signal } = scope
    const replace = (items: Registration<Stages[K]>[]) => {
      this.entries = { ...this.entries, [stage]: items }
      this.flow = new HookFlow(this.entries)
    }
    const remove = () => {
      const active = this.entries[stage]
      if (!active?.includes(registration)) return
      signal?.removeEventListener('abort', remove)
      replace(active.filter((item) => item !== registration))
    }
    const registration = {
      order: scope[position] ?? this.sequence++,
      callback,
      scope: { ...scope },
      id,
      remove,
      example,
    }
    replace([...(this.entries[stage] ?? []), registration].sort(priority))
    signal?.addEventListener('abort', remove, { once: true })
    return remove
  }

  private named<K extends NamedStage>(stage: K, id: string, handler: Stages[K], scope?: HookScope, example?: string) {
    const kinds: NamedStage[] =
      stage === 'asyncPrompt' || stage === 'prompt'
        ? ['prompt', 'asyncPrompt']
        : stage === 'command' || stage === 'program'
          ? ['command', 'program']
          : [stage]
    const overlaps = (other: HookScope) =>
      (['worldId', 'chatId', 'characterId'] as const).every(
        (key) => scope?.[key] === undefined || other[key] === undefined || other[key] === scope[key],
      )
    if (
      !/^[a-z][a-z0-9._-]{0,63}$/i.test(id) ||
      kinds.some((kind) => this.entries[kind]?.some((r) => r.id === id && overlaps(r.scope)))
    )
      throw new DomainError('INVALID_HOOK_NAME')
    return this.register(stage, handler, scope, id, example)
  }

  readonly api: Hooks = Object.freeze({
    on: this.on.bind(this),
    transformInput: this.transformInput.bind(this),
    transformReply: this.transformReply.bind(this),
    addPrompt: this.addPrompt.bind(this),
    addAsyncPrompt: this.addAsyncPrompt.bind(this),
    registerProgram: this.registerProgram.bind(this),
    registerCommand: this.registerCommand.bind(this),
    registerTool: this.registerTool.bind(this),
    registerMacro: this.registerMacro.bind(this),
    registerTokenCounter: this.registerTokenCounter,
    use: this.use.bind(this),
  })

  constructor(db: DatabaseSync) {
    this.db = db
  }

  on<K extends keyof HookEvents>(name: K, callback: Listener<K>, scope?: HookScope) {
    return subscribe<Listener<K>>(this.listeners[name], callback, scope ?? {}, scope?.[position] ?? this.sequence++)
  }

  use<K extends Exclude<Stage, NamedStage>>(stage: K, callback: Stages[K], scope?: HookScope) {
    return this.register(stage, callback, scope)
  }
  transformInput(callback: Stages['input'], scope?: Omit<HookScope, 'characterId'>) {
    return this.use('input', callback, scope)
  }
  transformReply(callback: Stages['reply'], scope?: HookScope) {
    return this.use('reply', callback, scope)
  }
  addPrompt(id: string, callback: Stages['prompt'], scope?: HookScope) {
    return this.named('prompt', id, callback, scope)
  }
  addAsyncPrompt(id: string, callback: Stages['asyncPrompt'], scope?: HookScope) {
    return this.named('asyncPrompt', id, callback, scope)
  }
  registerTool(tool: HookTool, scope?: HookScope) {
    return this.named('toolDefinition', tool.name, defineTool(tool), scope)
  }
  registerMacro(name: string, callback: Stages['macro'], scope?: HookScope) {
    return this.named('macro', name.toLowerCase(), callback, scope)
  }
  registerProgram(program: ProgramName, callback: Stages['program'], scope?: HookScope) {
    const { name, example } = typeof program === 'string' ? { name: program, example: undefined } : program
    if (builtinCommands.has(name.toLowerCase())) throw new DomainError('INVALID_HOOK_NAME')
    return this.named('program', name.toLowerCase(), callback, scope, example)
  }
  registerCommand(name: string, callback: Stages['command'], scope?: HookScope) {
    if (builtinCommands.has(name.toLowerCase())) throw new DomainError('INVALID_HOOK_NAME')
    return this.named('command', name.toLowerCase(), callback, scope)
  }

  has(name: keyof HookEvents) {
    return this.listeners[name].size > 0
  }

  // Capture the subscriber set at write time. An observer failure cannot undo a committed write.
  emit<K extends keyof HookEvents>(name: K, event: HookEvents[K]) {
    if (this.has(name)) this.publish(name, event, () => event)
  }

  publish<K extends keyof HookEvents>(name: K, target: Target, build: () => HookEvents[K] | undefined) {
    const set = this.listeners[name]
    if (!set.size) return
    const listeners = [...set].filter((item) => applies(item.scope, target)).sort(priority)
    if (!listeners.length && name !== 'chat.selected') return
    const failed = (error: unknown) => logFailure({ event: 'hook.failed', hook: name }, error)
    const notify = () => {
      if (!set.size || !listeners.length) return
      let snapshot: Readonly<HookEvents[K]>
      try {
        const event = build()
        if (!event) return
        snapshot = Object.freeze(event)
      } catch (error) {
        failed(error)
        return
      }
      for (const item of listeners) {
        if (!set.has(item)) continue
        try {
          const result: unknown = item.callback(snapshot)
          if (result && typeof result === 'object' && 'then' in result) void Promise.resolve(result).catch(failed)
        } catch (error) {
          failed(error)
        }
      }
    }
    afterCommit(this.db, notify, name === 'chat.selected' ? set : notify)
  }

  clear() {
    for (const set of Object.values(this.listeners)) for (const item of set) item.remove()
    for (const items of Object.values(this.entries)) for (const registration of items) registration.remove()
    this.counters.clear()
  }
}
