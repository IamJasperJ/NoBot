import { useEffect, useLayoutEffect } from 'react'
import type { FrontendEvent } from '../../shared/plugins.ts'
import type { Chat, Panel } from './api.ts'

type Editor = { target: 'composer' | 'message' }
type Details = {
  'page.changed': { worldId: number; chatId: number | null }
  'page.visibility': { visible: boolean }
  'panel.changed': { active: Panel | null; pinned: Panel[] }
  'branch.changed': { chatId: number; leaf: number | null }
  'generation.busy': { busy: boolean }
  'editor.focus': Editor
  'editor.blur': Editor
  'editor.input': Editor
  'editor.selection': Editor & { selected: boolean }
  'editor.submit': Editor
  'message.rendered': { chatId: number; id: number; role: 'user' | 'assistant' }
}
const listeners = new Map<FrontendEvent, Set<MessagePort>>()
function emit<K extends FrontendEvent>(name: K, detail: Details[K]) {
  for (const port of listeners.get(name) ?? []) port.postMessage({ type: 'event', name, detail })
}

// Only deliver metadata. A DOM commit is not a database write or a completed generation.
export function observe(port: MessagePort, events: readonly FrontendEvent[]) {
  for (const name of events) {
    if (!listeners.has(name)) listeners.set(name, new Set())
    listeners.get(name)!.add(port)
  }
  return () => {
    for (const name of events) listeners.get(name)?.delete(port)
  }
}

export function usePageEvents(worldId: number, chat: Chat | null, active: Panel | null, pins: Panel[]) {
  const chatId = chat?.cursor.id ?? null
  const leaf = chat?.cursor.leaf ?? null
  useLayoutEffect(() => emit('page.changed', { worldId, chatId }), [worldId, chatId])
  useLayoutEffect(() => {
    if (chatId) emit('branch.changed', { chatId, leaf })
  }, [chatId, leaf])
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
