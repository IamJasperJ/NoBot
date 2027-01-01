import { contentText, type Message } from '@earendil-works/pi-ai'
import type { ChatCursor, ChatStore } from '../chats/store.ts'
import type { Timeline } from '../chats/timeline.ts'
import { type PromptContext, promptCursor, type SpeakerContext } from '../hooks/bus.ts'
import type { HookFlow } from '../hooks/flow.ts'
import { blockPatch, bounded, contribution, invalid, type Line, priority, sync } from '../hooks/stages.ts'
import { DomainError } from '../i18n/index.ts'
import type { Candidate } from '../lore/activation.ts'
import type { Block } from './blocks.ts'
import { isDialogue } from './history.ts'

export type PromptChange = {
  plugin: string
  action: 'add' | 'change' | 'remove' | 'history' | 'lore' | 'prefix' | 'parameter'
  block?: string
  before?: number
  after?: number
}
export interface Customization {
  changes?: PromptChange[]
  chat?: ChatCursor
  replies?: ReturnType<Timeline['replies']>
  flow: HookFlow
  context: SpeakerContext
  preview: boolean
}

function lines(messages: Message[]): readonly Line[] {
  return Object.freeze(
    messages.flatMap((m) =>
      m.role === 'user' || m.role === 'assistant'
        ? [Object.freeze({ role: m.role, text: contentText(m.content) })]
        : [],
    ),
  )
}

// Select one contiguous replacement for the turn, including all group speakers.
// Resolve against the actual parent of a retry. Never consume the last line of a continuation.
export function historyPrefix(store: ChatStore, chat: ChatCursor, flow: HookFlow) {
  if (!chat.leaf || !flow.has('historyPrefix')) return
  const scope = { chatId: chat.id, worldId: chat.worldId }
  for (const { callback, scope: owner } of flow.matching('historyPrefix', scope)) {
    const plugin = owner.pluginId
    if (!plugin) invalid()
    const record = store.contextRecords.latest(chat, plugin, chat.leaf)
    if (!record?.remaining) continue
    const { through, data, remaining } = record
    return {
      plugin,
      remaining,
      render(history: Message[], omitted: ReadonlySet<number>): Block {
        const recent: Message[] = []
        for (let i = history.length - 1; i >= 0 && recent.length < 3; i--) {
          if (!omitted.has(i)) recent.push(history[i]!)
        }
        const messages = lines(recent.reverse())
        const text = sync('historyPrefix', () => callback(Object.freeze({ ...scope, through, data, messages })))
        if (typeof text !== 'string' || !text.trim() || text.length > 12000) invalid()
        return {
          id: `prefix/${plugin}`,
          source: String(through),
          text,
          role: 'system',
          placement: 'before',
          required: true,
          locked: true,
          order: 0,
          priority: 100,
        }
      },
    }
  }
}

// A filter may narrow the visible set, never recover excluded messages or duplicate an entry.
function subset<T, Id>(items: T[], selection: readonly Id[], id: (value: T, i: number) => Id) {
  if (!Array.isArray(selection)) invalid()
  const keep = new Set(selection)
  const result = items.filter((value, i) => keep.has(id(value, i)))
  if (keep.size !== selection.length || result.length !== selection.length) invalid()
  return result
}

export function selectHistory(hooks: Customization, previous: Message[]) {
  const { flow, context, preview } = hooks
  for (const { callback, scope } of flow.matching('history', context)) {
    const visible = previous.filter(isDialogue)
    const messages = lines(visible)
    const result = sync('history', () => callback(Object.freeze({ ...context, preview, messages })))
    if (result !== undefined) {
      previous = subset(visible, result, (_, i) => i)
      if (previous.length !== visible.length)
        hooks.changes?.push({
          plugin: scope.pluginId ?? 'host',
          action: 'history',
          before: visible.length,
          after: previous.length,
        })
    }
  }
  return previous
}

export function selectLore(hooks: Customization, books: Candidate[]) {
  const { flow, context, preview } = hooks
  for (const { callback, scope } of flow.matching('lore', context)) {
    const entries = Object.freeze(
      books.map(({ key, source, entry }) =>
        Object.freeze({ key, source, title: entry.title, position: entry.position, content: entry.content }),
      ),
    )
    const result = sync('lore', () => callback(Object.freeze({ ...context, preview, entries })))
    if (result !== undefined) {
      books = subset(books, result, (e) => e.key)
      if (books.length !== entries.length)
        hooks.changes?.push({
          plugin: scope.pluginId ?? 'host',
          action: 'lore',
          before: entries.length,
          after: books.length,
        })
    }
  }
  return books
}

function patchBlocks(hooks: Customization, blocks: Block[], excluded: { id: string; reason: string }[]) {
  const { flow, context, preview } = hooks
  for (const { callback, scope } of flow.matching('blocks', context)) {
    const visible = Object.freeze(
      blocks.map(({ id, role, text, placement, order, required, locked }, index) =>
        Object.freeze({ id, index, role, text, placement, order, required, locked: !!locked }),
      ),
    )
    const changes = sync('blocks', () =>
      callback(Object.freeze({ ...context, preview, blocks: visible, replies: hooks.replies })),
    )
    if (changes === undefined) continue
    if (!Array.isArray(changes) || changes.length > blocks.length) invalid()
    const seen = new Set<number>()
    const omitted = new Set<number>()
    for (const patch of changes) {
      const parsed = blockPatch.safeParse(patch)
      if (!parsed.success) invalid()
      const { index, omit, ...fields } = parsed.data
      const block = blocks[index]
      if (!block || seen.has(index) || block.locked) invalid()
      seen.add(index)
      hooks.changes?.push({
        plugin: scope.pluginId ?? 'host',
        action: omit ? 'remove' : 'change',
        block: block.id,
        before: block.text.length,
        after: omit ? 0 : (fields.text ?? block.text).length,
      })
      if (omit) {
        if (block.required) invalid()
        omitted.add(index)
        excluded.push({ id: block.id, reason: 'hook' })
      } else {
        if (fields.text !== undefined) delete block.presetText
        for (const [key, value] of Object.entries(fields))
          if (value !== undefined) Object.assign(block, { [key]: value })
      }
    }
    if (omitted.size) {
      const retained = blocks.filter((_, index) => !omitted.has(index))
      blocks.length = 0
      for (const item of retained) blocks.push(item)
    }
  }
}

type Compilation = { blocks: Block[]; excluded: { id: string; reason: string }[] }

// Return a preparation step only for asynchronous providers. Render may run many times on tool rounds.
export function customize(hooks: Customization, history: Message[], result: Compilation) {
  const { flow, context, preview } = hooks
  const { blocks, excluded } = result
  const immediate = flow.matching('prompt', context)
  const deferred = flow.matching('asyncPrompt', context)
  const contributions: Block[] = []
  function append(name: string, value: unknown, plugin = 'host') {
    if (value === undefined) return
    const parsed = contribution.safeParse(value)
    if (!parsed.success) invalid()
    const id = `hook/${name}`
    hooks.changes?.push({ plugin, action: 'add', block: id, after: parsed.data.text.length })
    contributions.push({ ...parsed.data, id, source: id, priority: 70, required: false })
  }
  function finish() {
    if (contributions.length) {
      const anchor = blocks.findIndex((b) =>
        ['newChat', 'newGroupChat', 'follow', 'groupNudge', 'continueNudge', 'jailbreak'].includes(b.id),
      )
      blocks.splice(anchor < 0 ? blocks.length : anchor, 0, ...contributions)
    }
    patchBlocks(hooks, blocks, excluded)
  }
  if (!immediate.length && !deferred.length) {
    finish()
    return
  }
  const info: PromptContext = Object.freeze({
    ...context,
    preview,
    messages: lines(history),
    [promptCursor]: hooks.chat && Object.freeze({ ...hooks.chat }),
  })
  if (!deferred.length) {
    for (const provider of immediate)
      append(
        provider.id!,
        sync('prompt', () => provider.callback(info)),
        provider.scope.pluginId,
      )
    finish()
    return
  }
  const providers = [
    ...immediate.map((p) => ({ ...p, async: false as const })),
    ...deferred.map((p) => ({ ...p, async: true as const })),
  ].sort(priority)
  return async (signal: AbortSignal) => {
    for (const p of providers) {
      signal.throwIfAborted()
      const value = p.async
        ? await bounded('asyncPrompt', signal, p.scope.timeoutMs, (s) => p.callback(info, s))
        : sync('prompt', () => p.callback(info))
      append(p.id!, value, p.scope.pluginId)
    }
    finish()
  }
}

export function requirePrepared(pending: unknown) {
  if (pending) throw new DomainError('ASYNC_PREVIEW_REQUIRED')
}
