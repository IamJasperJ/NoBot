import { useSyncExternalStore } from 'react'
import { z } from 'zod'
import {
  type BrowserContext,
  describeOperation,
  type Operation,
  type TurnProjection,
  turnProjection,
} from '../../../shared/generation.ts'
import type { Chat } from '../api.ts'
import type { useT } from '../i18n.ts'
import { waitForPanels } from './automatic.ts'

const tags = z
  .array(
    z.strictObject({
      name: z.string().regex(/^[a-z][a-z0-9_~-]{0,47}$/i),
      title: z.string().min(1).max(80),
      kind: z.enum(['fold', 'choices', 'hide']),
      leading: z.boolean().optional(),
      stream: z.boolean().optional(),
      recover: z.boolean().optional(),
      depth: z.number().int().min(0).max(20).optional(),
      tone: z.enum(['rose', 'violet']).optional(),
    }),
  )
  .max(24)
export type Tag = z.infer<typeof tags>[number] & { caseSensitive?: boolean }
type Binding = {
  plugin: string
  preset: boolean
  history: boolean
  port: MessagePort
  authorize: (revision: number) => Promise<{ token: string }>
  signal: AbortSignal
  t: ReturnType<typeof useT>
  chat: number
  display?: Tag[]
  prepare: boolean
}
const active = new Map<MessagePort, Binding>()
const listeners = new Set<() => void>()
let rules = new Map<number, Tag[]>()
function publish() {
  rules = new Map()
  for (const binding of active.values())
    if (binding.display) rules.set(binding.chat, [...(rules.get(binding.chat) ?? []), ...binding.display])
  for (const listener of listeners) listener()
}
function subscribe(fn: () => void) {
  listeners.add(fn)
  return () => {
    listeners.delete(fn)
  }
}
export function useDisplay(chat: number) {
  return useSyncExternalStore(subscribe, () => rules.get(chat))
}
export function attach(binding: Omit<Binding, 'prepare'>) {
  active.set(binding.port, { ...binding, prepare: false })
  return () => {
    const previous = active.get(binding.port)
    active.delete(binding.port)
    if (previous?.display) publish()
  }
}
export function register(port: MessagePort, filters: readonly string[], name: unknown, value: unknown) {
  const binding = active.get(port)
  if (!binding || typeof name !== 'string' || !filters.includes(name)) return false
  if (name === 'display') {
    const result = tags.safeParse(value)
    if (!result.success) return false
    binding.display = result.data
    publish()
    return true
  }
  if (name !== 'dialogue' || typeof value !== 'boolean') return false
  binding.prepare = value
  return true
}

function transform(binding: Binding, value: TurnProjection, revision: number, preview: boolean, operation: Operation) {
  const { port, signal, t } = binding
  return new Promise<TurnProjection>((resolve, reject) => {
    const { port1, port2 } = new MessageChannel()
    const cleanup = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', stop)
      port1.close()
    }
    function fail(message: string) {
      cleanup()
      reject(new Error(message))
    }
    const stop = () => fail(t('插件已停止，请重新发送。'))
    const timer = setTimeout(() => fail(t('插件处理对话超时。')), 3500)
    signal.addEventListener('abort', stop, { once: true })
    port1.onmessage = ({ data }) => {
      const result = turnProjection.safeParse(data?.projection)
      if (
        !result.success ||
        !!value.dialogue !== !!result.data.dialogue ||
        value.dialogue?.previous?.id !== result.data.dialogue?.previous?.id ||
        result.data.dialogue?.text.trim() === '' ||
        result.data.dialogue?.previous?.text.trim() === '' ||
        (result.data.history && !binding.history)
      )
        return fail(t('插件返回的对话格式无效。'))
      cleanup()
      resolve({ dialogue: result.data.dialogue, history: result.data.history ?? value.history })
    }
    port.postMessage(
      {
        type: 'prepare',
        value: value.dialogue,
        history: binding.history ? value.history : undefined,
        operation: describeOperation(operation),
        revision,
        preview,
      },
      [port2],
    )
  })
}

export async function projection(
  chat: Chat,
  operation: Operation,
  preview: boolean,
): Promise<BrowserContext['projection']> {
  const text = operation.type === 'ask' && operation.text.trim() ? operation.text : undefined
  if (!text && !['retry', 'continue', 'follow'].includes(operation.type)) return
  if (chat.scriptPreset) await waitForPanels(chat.cursor.id)
  const bindings = [...active.values()].filter((b) => b.chat === chat.cursor.id && b.prepare && (text || b.history))
  if (!bindings.length) return
  // Preset transformations run before chat extensions. Never depend on iframe startup order.
  bindings.sort((a, b) => Number(b.preset) - Number(a.preset) || a.plugin.localeCompare(b.plugin, 'en'))
  const grants = await Promise.all(bindings.map((b) => b.authorize(chat.cursor.revision)))
  const last = chat.messages.at(-1)
  const previous =
    last &&
    last.id === chat.cursor.leaf &&
    last.role === 'assistant' &&
    !last.excluded &&
    (last.kind === 'dialogue' || last.kind === 'character') &&
    last.content
      ? { id: last.id, text: last.content }
      : undefined
  let value: TurnProjection = { dialogue: text ? { text, previous } : undefined }
  for (const binding of bindings) {
    binding.signal.throwIfAborted()
    value = await transform(binding, value, chat.cursor.revision, preview, operation)
  }
  const { dialogue, history } = value
  if (dialogue && dialogue.previous?.text === previous?.text) delete dialogue.previous
  if (dialogue && dialogue.text === text && !dialogue.previous) delete value.dialogue
  if (!value.dialogue && !history?.length) return
  for (const binding of bindings) binding.signal.throwIfAborted()
  return { tokens: grants.map((g) => g.token), ...value }
}
