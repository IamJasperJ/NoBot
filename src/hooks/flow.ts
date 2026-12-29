import { DomainError } from '../i18n/index.ts'
import { type GenerationSettings, generationSchema } from '../prompt/generation.ts'
import type { InputContext, SpeakerContext } from './bus.ts'
import { applies, bounded, invalid, type Registration, type Stage, type Stages, sync, type Target } from './stages.ts'

export type Entries = { [K in Stage]?: readonly Registration<Stages[K]>[] }
export type GuardStage = 'tool' | 'commit' | 'request'

// The registry replaces the affected list on registration changes. Existing turns retain their original lists.
export class HookFlow {
  private readonly entries: Entries

  constructor(entries: Entries = {}) {
    this.entries = entries
  }

  has(stage: Stage) {
    return !!this.entries[stage]?.length
  }

  matching<K extends Stage>(stage: K, target: Target): readonly Registration<Stages[K]>[] {
    const entries = this.entries[stage]
    return entries?.filter((r) => applies(r.scope, target)) ?? []
  }

  input(context: InputContext) {
    if (!this.has('input')) return context.text
    let text = context.text
    for (const { callback } of this.matching('input', context)) {
      text = nextText(
        text,
        sync('input', () => callback(Object.freeze({ ...context, text }))),
        40000,
      )
    }
    return text
  }

  message(context: Parameters<Stages['message']>[0]) {
    let text = context.text
    if (context.kind === 'player') text = this.input(context)
    for (const { callback } of this.matching('message', context)) {
      text = nextText(
        text,
        sync('message', () => callback(Object.freeze({ ...context, text }))),
        context.kind === 'edit' ? 80000 : 40000,
      )
    }
    return text
  }

  reply(context: SpeakerContext) {
    if (!this.has('reply')) return
    const steps = this.matching('reply', context)
    if (!steps.length) return
    return (original: string) => {
      let text = original
      for (const { callback } of steps)
        text = nextText(
          text,
          sync('reply', () => callback(Object.freeze({ ...context, text }))),
          80000,
        )
      return text
    }
  }

  settings(context: SpeakerContext, preview: boolean, model: string, initial: GenerationSettings = {}) {
    let settings = initial
    for (const { callback } of this.matching('generation', context)) {
      const snapshot = Object.freeze({
        ...settings,
        ...(settings.stop ? { stop: Object.freeze([...settings.stop]) } : {}),
      })
      const patch = sync('generation', () =>
        callback(Object.freeze({ ...context, preview, model, settings: snapshot })),
      )
      if (patch === undefined) continue
      const parsed = generationSchema.safeParse(patch)
      if (!parsed.success) invalid()
      const result = generationSchema.safeParse({ ...settings, ...parsed.data })
      if (!result.success) invalid()
      settings = result.data
    }
    return settings
  }

  macros(target: Target) {
    if (!this.has('macro') || target.worldId === null) return
    const worldId = target.worldId
    const resolvers = new Map(this.matching('macro', target).map((r) => [r.id, r.callback]))
    return (name: string, args: readonly string[]) => {
      const callback = resolvers.get(name)
      if (!callback) return
      const value = sync('macro', () =>
        callback(
          Object.freeze({
            worldId,
            chatId: target.chatId ?? null,
            characterId: target.characterId ?? null,
            name,
            args: Object.freeze([...args]),
          }),
        ),
      )
      if (value !== undefined && (typeof value !== 'string' || value.length > 12000)) invalid()
      return value
    }
  }

  async allow<K extends GuardStage>(stage: K, context: Parameters<Stages[K]>[0], signal: AbortSignal) {
    const snapshot = Object.freeze(context)
    for (const { callback, scope } of this.matching(stage, context)) {
      const decide = callback as (ctx: typeof snapshot, signal: AbortSignal) => ReturnType<Stages[K]>
      const answer = await bounded(stage, signal, scope.timeoutMs, (s) => decide(snapshot, s))
      if (answer === false) throw new DomainError('HOOK_BLOCKED')
      if (answer !== true && answer !== undefined) invalid()
    }
  }
}

function nextText(previous: string, next: unknown, limit: number) {
  if (next === undefined || next === previous) return previous
  if (typeof next !== 'string' || !next.trim() || next.length > limit) invalid()
  return next
}
