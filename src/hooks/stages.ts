import { z } from 'zod'
import type { Operation } from '../../shared/generation.ts'
import type { JsonValue } from '../../shared/variables.ts'
import type { Timeline } from '../chats/timeline.ts'
import { DomainError } from '../i18n/index.ts'
import type { ManualLine } from '../play/schema.ts'
import type { Block } from '../prompt/blocks.ts'
import type { GenerationSettings } from '../prompt/generation.ts'
import { promptRole } from '../prompt/preset.ts'
import { logFailure } from '../runtime/log.ts'
import type { HookScope, InputContext, PromptContext, ReplyContext, SpeakerContext } from './bus.ts'
import type { defineTool } from './tools.ts'

export interface Target {
  worldId: number | null
  chatId?: number | null
  characterId?: string | null
}
type Chat = { worldId: number; chatId: number | null }
type Speaking = SpeakerContext & { preview: boolean }
type Running = SpeakerContext & { runId: string }
type Write = Chat & {
  characterId: string | null
  kind: 'player' | 'character' | 'narrator' | 'edit' | 'greeting'
  images?: readonly string[]
  text: string
  preview: boolean
}
type Result<T> = T | undefined
type Awaitable<T> = T | Promise<T>
type Filter<Context, Value> = (input: Readonly<Context>) => Result<Value>
type Guard<Context> = (input: Readonly<Context>, signal: AbortSignal) => Awaitable<boolean | undefined>
export type SpeakerOption = Readonly<{ id: string; characterId: string; name: string }>
export type Line = Readonly<{ role: 'user' | 'assistant'; text: string }>
export type HookBlock = Readonly<
  Pick<Block, 'id' | 'text' | 'role' | 'order' | 'placement' | 'required'> & { index: number; locked: boolean }
>
export type HookLore = Readonly<{ key: string; source: string; title: string; position: string; content: string }>

const placement = z.union([z.enum(['before', 'after']), z.number().int().min(0).max(500)])
const order = z.number().int().min(-100000).max(100000)
export const contribution = z.strictObject({
  text: z.string().trim().min(1).max(12000),
  role: promptRole.default('system'),
  placement: placement.default('before'),
  order: order.default(100),
})
export const blockPatch = z.strictObject({
  index: z.number().int().nonnegative(),
  text: z.string().trim().min(1).max(40000).optional(),
  placement: placement.optional(),
  role: promptRole.optional(),
  order: order.optional(),
  omit: z.boolean().optional(),
})
export type PromptContribution = z.input<typeof contribution>
export type CustomAction = { type: 'line'; line: ManualLine } | { type: 'run'; operation: Operation }

export interface Stages {
  input: Filter<InputContext, string>
  reply: Filter<ReplyContext, string>
  message: Filter<Write, string>
  speakers: Filter<
    Chat & {
      preview: boolean
      operation: 'ask' | 'auto' | 'follow'
      text?: string
      actors: readonly SpeakerOption[]
      selected: readonly string[]
    },
    readonly string[]
  >
  generation: Filter<
    Speaking & { model: string; settings: Readonly<Omit<GenerationSettings, 'stop'> & { stop?: readonly string[] }> },
    GenerationSettings
  >
  history: Filter<Speaking & { messages: readonly Line[] }, readonly number[]>
  historyPrefix: (input: Readonly<Chat & { through: number; data: JsonValue; messages: readonly Line[] }>) => string
  lore: Filter<Speaking & { entries: readonly HookLore[] }, readonly string[]>
  blocks: Filter<
    Speaking & { blocks: readonly HookBlock[]; replies?: ReturnType<Timeline['replies']> },
    readonly z.input<typeof blockPatch>[]
  >
  prompt: Filter<PromptContext, PromptContribution>
  asyncPrompt: (event: Readonly<PromptContext>, signal: AbortSignal) => Promise<Result<PromptContribution>>
  toolDefinition: ReturnType<typeof defineTool>
  macro: Filter<Chat & { characterId: string | null; name: string; args: readonly string[] }, string>
  program: Filter<Chat & { source: string }, import('../play/program.ts').Program | null>
  command: Filter<Chat & { name: string; text: string }, CustomAction>
  request: Guard<Running & { model: string; request: number; tokens: number }>
  tool: Guard<Running & { name: string }>
  commit: Guard<Running & { text: string }>
}
export type NamedStage = 'toolDefinition' | 'macro' | 'command' | 'program' | 'prompt' | 'asyncPrompt'
export type Stage = keyof Stages
export type Unsubscribe = () => void
export type Registration<T> = {
  order: number
  callback: T
  scope: HookScope
  remove: Unsubscribe
  id?: string
  example?: string
}

export function subscribe<T>(set: Set<Registration<T>>, callback: T, scope: HookScope, order: number) {
  const { signal } = scope
  if (signal?.aborted) return () => {}
  const registration = { order, callback, scope: { ...scope }, remove }
  function remove() {
    if (!set.delete(registration)) return
    signal?.removeEventListener('abort', remove)
  }
  set.add(registration)
  signal?.addEventListener('abort', remove, { once: true })
  return remove
}

export function applies(scope: HookScope, target: Target) {
  return (
    (scope.worldId === undefined || scope.worldId === target.worldId) &&
    (scope.chatId === undefined || scope.chatId === target.chatId) &&
    (scope.characterId === undefined || scope.characterId === target.characterId)
  )
}

export function priority(
  a: Pick<Registration<unknown>, 'scope' | 'order'>,
  b: Pick<Registration<unknown>, 'scope' | 'order'>,
) {
  return (b.scope.priority ?? 0) - (a.scope.priority ?? 0) || a.order - b.order
}

export function invalid(): never {
  throw new DomainError('INVALID_HOOK_RESULT')
}

export function sync<T>(stage: Stage, callback: () => T): T {
  let value: T
  try {
    value = callback()
  } catch (error) {
    logFailure({ event: 'hook.failed', hook: stage }, error)
    throw new DomainError('HOOK_FAILED')
  }
  if (value && typeof value === 'object' && 'then' in value) {
    void Promise.resolve(value).catch((error) => logFailure({ event: 'hook.failed', hook: stage }, error))
    invalid()
  }
  return value
}

// The deadline also bounds callbacks that ignore their signal. Never await a hook inside a write transaction.
export async function bounded<T>(
  stage: Stage,
  parent: AbortSignal,
  timeout: number | undefined,
  work: (signal: AbortSignal) => Awaitable<T>,
): Promise<T> {
  parent.throwIfAborted()
  const controller = new AbortController()
  const signal = AbortSignal.any([parent, controller.signal])
  let abort!: () => void
  const stopped = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
  })
  const timer = setTimeout(() => controller.abort(new DomainError('HOOK_TIMEOUT')), timeout ?? 10000)
  try {
    const task = Promise.resolve().then(() => {
      signal.throwIfAborted()
      return work(signal)
    })
    const value = await Promise.race([task, stopped])
    signal.throwIfAborted()
    return value
  } catch (error) {
    if (signal.aborted) throw signal.reason
    logFailure({ event: 'hook.failed', hook: stage }, error)
    throw new DomainError('HOOK_FAILED')
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', abort)
  }
}
