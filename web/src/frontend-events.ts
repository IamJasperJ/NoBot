import { useEffect, useLayoutEffect, useRef } from 'react'
import { isDraftType, type Progress } from '../../shared/generation.ts'
import type { FrontendEvent } from '../../shared/plugins.ts'
import type { Chat, Panel, PanelSession } from './api.ts'

type Editor = { target: 'composer' | 'message' }
type RunScope = { chatId: number; attempt: number }
type Details = {
  'page.changed': { worldId: number; chatId: number | null }
  'page.visibility': { visible: boolean }
  'panel.changed': { active: Panel | null; pinned: Panel[] }
  'branch.changed': { chatId: number; leaf: number | null } & NonNullable<Chat['navigation']>
  'generation.busy': { busy: boolean }
  'generation.started': RunScope & { operation: string; automatic: boolean; actor?: number; resumed: boolean }
  'generation.stream': RunScope & { speaker: number; offset: number; text: string }
  'generation.finished': RunScope & {
    status: 'completed' | 'cancelled' | 'failed'
    saved: boolean
    revision?: number
    code?: string
  }
  'history.loaded': { chatId: number; count: number }
  'editor.focus': Editor
  'editor.blur': Editor
  'editor.input': Editor
  'editor.selection': Editor & { selected: boolean }
  'editor.submit': Editor
  'message.rendered': { chatId: number; id: number; role: 'user' | 'assistant' }
}
const listeners = new Map<FrontendEvent, Set<MessagePort>>()
const owners = new WeakMap<MessagePort, PanelSession>()
function emit<K extends FrontendEvent>(name: K, detail: Details[K]) {
  for (const port of listeners.get(name) ?? []) {
    if ('chatId' in detail && name !== 'page.changed') {
      const owner = owners.get(port)
      if (owner?.chat && owner.chat !== detail.chatId) continue
      if (
        (name === 'generation.stream' || name === 'history.loaded') &&
        (!owner?.chat || !owner.permissions.includes('messages.read'))
      )
        continue
    }
    port.postMessage({ type: 'event', name, detail })
  }
}

// Only the scoped, read-authorized stream carries dialogue. Other UI notifications contain metadata.
export function observe(port: MessagePort, events: readonly FrontendEvent[], session: PanelSession) {
  owners.set(port, session)
  for (const name of events) {
    if (!listeners.has(name)) listeners.set(name, new Set())
    listeners.get(name)!.add(port)
  }
  return () => {
    owners.delete(port)
    for (const name of events) listeners.get(name)?.delete(port)
  }
}

export const historyLoaded = (chatId: number, count: number) => emit('history.loaded', { chatId, count })

let serial = 0
// Only public dialogue enters the stream. A snapshot replaces a draft after reconnect or tool use.
export function generationEvents(chat: Chat, request: Progress['operation'], resumed: boolean, automatic = false) {
  if (isDraftType(request.type)) return
  const scope = { chatId: chat.cursor.id, attempt: ++serial }
  const actor =
    'target' in request && request.target
      ? chat.members.filter((m) => m.controller === 'ai').findIndex((m) => m.id === request.target)
      : -1
  emit('generation.started', {
    ...scope,
    operation: request.type === 'retry' ? (request.mode ?? 'swipe') : request.type,
    automatic: automatic || request.type === 'auto',
    ...(actor >= 0 && { actor }),
    resumed,
  })
  let timer: number | undefined
  let text = '',
    sent = '',
    speaker = -1
  function flush() {
    clearTimeout(timer)
    timer = undefined
    if (text === sent) return
    const offset = text.startsWith(sent) ? sent.length : 0
    emit('generation.stream', { ...scope, speaker, offset, text: text.slice(offset) })
    sent = text
  }
  function append(delta: string) {
    if (!listeners.get('generation.stream')?.size) return
    text += delta
    timer ??= window.setTimeout(flush, 100)
  }
  function snapshot(run: Progress) {
    const index = run.drafts.length - 1
    if (index < 0) return
    if (speaker !== index) {
      flush()
      speaker = index
      sent = ''
    }
    text = run.drafts[index]!.text
    if (text !== sent) append('')
  }
  return {
    append,
    snapshot,
    dispose: () => clearTimeout(timer),
    seal(run?: Progress) {
      if (run?.phase === 'completed') {
        snapshot(run)
        flush()
      }
      clearTimeout(timer)
    },
    finish(run: Progress | undefined, cancelled: boolean, revision?: number) {
      const status = run && run.phase !== 'writing' ? run.phase : cancelled ? 'cancelled' : 'failed'
      emit('generation.finished', { ...scope, status, saved: !!run?.saved, revision, code: run?.diagnostic?.code })
    },
  }
}

export function usePageEvents(worldId: number, chat: Chat | null, active: Panel | null, pins: Panel[]) {
  const chatId = chat?.cursor.id ?? null
  const leaf = chat?.cursor.leaf ?? null
  useLayoutEffect(() => emit('page.changed', { worldId, chatId }), [worldId, chatId])
  const prior = useRef<{ chatId: number | null; revision?: number }>({ chatId: null })
  const navigation = chat?.navigation
  useLayoutEffect(() => {
    if (chatId && navigation && prior.current.chatId === chatId && prior.current.revision !== navigation.revision)
      emit('branch.changed', { chatId, leaf, ...navigation })
    prior.current = { chatId, revision: navigation?.revision }
  }, [chatId, leaf, navigation])
  useEffect(() => emit('panel.changed', { active, pinned: pins }), [active, pins])

  useEffect(() => {
    const visibility = () => emit('page.visibility', { visible: !document.hidden })
    document.addEventListener('visibilitychange', visibility)
    return () => document.removeEventListener('visibilitychange', visibility)
  }, [])
}

export const generationBusy = (busy: boolean) => emit('generation.busy', { busy })
export const messageRendered = (detail: Details['message.rendered']) => emit('message.rendered', detail)
export const editorSubmit = (target: Editor['target']) => emit('editor.submit', { target })
export function editorEvents(target: Editor['target']) {
  return {
    onFocus: () => emit('editor.focus', { target }),
    onBlur: () => emit('editor.blur', { target }),
    onInput: () => emit('editor.input', { target }),
    onSelect: ({ currentTarget: el }: { currentTarget: HTMLTextAreaElement }) =>
      emit('editor.selection', { target, selected: el.selectionStart !== el.selectionEnd }),
  }
}
