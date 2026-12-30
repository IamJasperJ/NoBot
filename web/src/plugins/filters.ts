import { useSyncExternalStore } from 'react'
import { z } from 'zod'
import {
  type BrowserContext,
  describeOperation,
  injectedPrompts,
  type Operation,
  projectsDialogue,
  promptInjections,
  type TurnProjection,
  turnProjection,
} from '../../../shared/generation.ts'
import { type PromptAnswer, type PromptStage, promptAnswer } from '../../../shared/prompt-channel.ts'
import type { Chat } from '../api.ts'
import type { useT } from '../i18n.ts'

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
type PromptHandler = (stage: PromptStage, turn: string, revision: number) => Promise<PromptAnswer>
export type OpenPrompt = (
  revision: number,
  signal: AbortSignal,
  handle: PromptHandler,
) => Promise<{ id: string; token: string }>
type Binding = {
  plugin: string
  preset?: string
  world: number
  history: boolean
  port: MessagePort
  authorize: (revision: number, signal: AbortSignal) => Promise<{ token: string }>
  grantInjections?: () => Promise<{ token: string }>
  restart: () => void
  openPrompt?: OpenPrompt
  signal: AbortSignal
  t: ReturnType<typeof useT>
  chat: number
  display?: Tag[]
  prepare: boolean
  injections: boolean
  prompt: boolean
  previews: number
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
export function previewing(port: MessagePort) {
  return !!active.get(port)?.previews
}
export function attach(binding: Omit<Binding, 'prepare' | 'prompt' | 'injections' | 'previews'>) {
  active.set(binding.port, { ...binding, prepare: false, prompt: false, injections: false, previews: 0 })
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
  if (typeof value !== 'boolean') return false
  if (name === 'dialogue') binding.prepare = value
  else if (name === 'injections' && binding.grantInjections) binding.injections = value
  else if (name === 'prompt' && binding.openPrompt) binding.prompt = value
  else return false
  return true
}

// Each callback has a private reply port, even when several turns overlap.
function invoke(
  binding: Binding,
  signal: AbortSignal,
  name: 'dialogue' | 'prompt' | 'injections',
  value: unknown,
  meta: { preview: boolean; [key: string]: unknown },
) {
  const { port, t } = binding
  signal.throwIfAborted()
  // 预览回调可能重叠。按面板计数，不影响其他会话和插件。
  if (meta.preview) binding.previews++
  return new Promise<unknown>((resolve, reject) => {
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
    // A discarded reply port cannot cancel arbitrary JavaScript. Discard the
    // entire sandbox if the callback is still running when its owner leaves.
    function interrupt(message: string) {
      fail(message)
      if (binding.preset && !binding.signal.aborted) binding.restart()
    }
    const stop = () => interrupt(t('插件已停止，请重新发送。'))
    const timer = setTimeout(() => interrupt(t('插件处理对话超时。')), name === 'prompt' ? 12000 : 3500)
    signal.addEventListener('abort', stop, { once: true })
    port1.onmessageerror = () => fail(t('插件返回的对话格式无效。'))
    port1.onmessage = ({ data }) => {
      cleanup()
      resolve(data?.value)
    }
    port.postMessage({ type: 'filter', name, value, meta }, [port2])
  }).finally(() => {
    if (meta.preview) binding.previews--
  })
}

async function transform(
  binding: Binding,
  value: TurnProjection,
  meta: { preview: boolean; [key: string]: unknown },
  signal: AbortSignal,
) {
  const { dialogue: input, ...context } = value
  const raw = await invoke(binding, signal, 'dialogue', input ?? {}, binding.history ? { ...meta, ...context } : meta)
  const invalid = () => new Error(binding.t('插件返回的对话格式无效。'))
  if (!raw || typeof raw !== 'object' || Object.getPrototypeOf(raw) !== Object.prototype) throw invalid()
  const { history, retain, omitEarlier, ...dialogue } = raw as Omit<TurnProjection, 'dialogue'>
  const result = turnProjection.safeParse({
    history,
    retain,
    omitEarlier,
    dialogue: Object.keys(dialogue).length ? dialogue : undefined,
  })
  if (
    !result.success ||
    !!input !== !!result.data.dialogue ||
    input?.previous?.id !== result.data.dialogue?.previous?.id ||
    result.data.dialogue?.text.trim() === '' ||
    result.data.dialogue?.previous?.text.trim() === '' ||
    ((history || retain || omitEarlier) && !binding.history) ||
    (value.omitEarlier && omitEarlier && value.omitEarlier.length !== omitEarlier.length)
  )
    throw invalid()
  const keep = { ...value.retain }
  for (const role of ['user', 'assistant'] as const) {
    const count = result.data.retain?.[role]
    if (count !== undefined) keep[role] = Math.min(keep[role] ?? count, count)
  }
  const prior = value.omitEarlier
  const next = result.data.omitEarlier
  return {
    omitEarlier: prior && next ? next.replaceAll('0', (_, i) => prior[i]!) : (next ?? prior),
    dialogue: result.data.dialogue,
    history: result.data.history ?? value.history,
    retain: Object.keys(keep).length ? keep : undefined,
  }
}

function matchingPanels(chat: Chat) {
  const { id, worldId } = chat.cursor
  return [...active.values()]
    .filter((b) => b.world === worldId && b.chat === id && (!b.preset || b.preset === chat.scriptPreset?.id))
    .sort((a, b) => Number(!!b.preset) - Number(!!a.preset) || a.plugin.localeCompare(b.plugin, 'en'))
}

const batch = z.strictObject({ prompts: promptInjections, receipt: z.number().int().nonnegative() })
export async function collectInjections(chat: Chat, preview: boolean, signal: AbortSignal) {
  const bindings = matchingPanels(chat).filter((b) => b.injections)
  if (!bindings.length) return
  const batches = await Promise.all(
    bindings.map(async (binding) => {
      const stopped = AbortSignal.any([signal, binding.signal])
      const raw = await invoke(binding, stopped, 'injections', {}, { revision: chat.cursor.revision, preview })
      const read = batch.safeParse(raw)
      if (!read.success) throw new Error(binding.t('插件返回的对话格式无效。'))
      const { receipt, prompts } = read.data
      const grant = prompts.length ? await binding.grantInjections!() : undefined
      stopped.throwIfAborted()
      return { binding, receipt, grant, prompts }
    }),
  )
  const result = injectedPrompts.safeParse(
    batches.flatMap(({ grant, prompts }) => (grant ? [{ ...grant, prompts }] : [])),
  )
  if (!result.success) throw new Error(bindings[0]!.t('插件返回的对话格式无效。'))
  return {
    injections: result.data.length ? result.data : undefined,
    accepted() {
      if (preview) return
      for (const { binding, receipt, prompts } of batches)
        if (prompts.length)
          binding.port.postMessage({
            type: 'event',
            name: 'injections.accepted',
            detail: { receipt, ids: prompts.map((p) => p.id) },
          })
    },
  }
}

export async function projection(
  chat: Chat,
  operation: Operation,
  preview: boolean,
  turnSignal: AbortSignal,
): Promise<BrowserContext['projection']> {
  const text = operation.type === 'ask' && operation.text.trim() ? operation.text : undefined
  if (!projectsDialogue(operation)) return
  turnSignal.throwIfAborted()
  const { revision } = chat.cursor
  const matching = matchingPanels(chat)
  const prompts = matching.filter((b) => b.prompt)
  const prompt = prompts[0]
  if (prompt && prompts.length > 1) throw new Error(prompt.t('同一会话只能由一个预设插件处理最终请求。'))
  const bindings = matching.filter((b) => b.prepare && (text || (operation.type !== 'ask' && b.history)))
  if (bindings.length && operation.type === 'auto' && operation.count > 1)
    throw new Error(bindings[0]!.t('历史处理插件仅支持单次接话。请将回复条数设为 1。'))
  if (!bindings.length && !prompt) return
  const meta = { revision, preview, operation: describeOperation(operation) }
  const signal = AbortSignal.any([turnSignal, ...bindings.map((b) => b.signal), ...(prompt ? [prompt.signal] : [])])
  const grants = await Promise.all(bindings.map((b) => b.authorize(revision, signal)))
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
  for (const binding of bindings) value = await transform(binding, value, meta, signal)
  const { dialogue, history } = value
  if (dialogue && dialogue.previous?.text === previous?.text) delete dialogue.previous
  if (dialogue && dialogue.text === text && !dialogue.previous) delete value.dialogue
  if (!value.dialogue && !history && !value.retain && !value.omitEarlier && !prompt) return
  const tokens = new Set(grants.map((g) => g.token))
  let channel: string | undefined
  if (prompt) {
    const ticket = await prompt.openPrompt!(revision, signal, async (stage, turn, revision) => {
      if (!prompt.prompt) throw new Error(prompt.t('插件已停止，请重新发送。'))
      const reply = promptAnswer.safeParse(await invoke(prompt, signal, 'prompt', stage, { ...meta, turn, revision }))
      if (!reply.success || reply.data.stage !== stage.stage) throw new Error(prompt.t('插件返回的对话格式无效。'))
      return reply.data
    })
    channel = ticket.id
    tokens.add(ticket.token)
  }
  signal.throwIfAborted()
  return { tokens: [...tokens], channel, ...value }
}
