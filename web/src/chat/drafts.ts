import { useState, useSyncExternalStore } from 'react'

import { z } from 'zod'
import type { Session } from '../../../shared/accounts.ts'
import { playerContent } from '../../../shared/images.ts'

const draft = z.strictObject({ ...playerContent, mode: z.enum(['ask', 'player', 'narrator', 'comment']) })
export type Draft = z.infer<typeof draft>
export type Mode = Draft['mode']
export const drafts = new Map<number, Draft>()
const empty: Draft = { mode: 'ask', text: '' }

const sending = new WeakSet<Draft>()
const tabDrafts = z.strictObject({
  session: z.string(),
  account: z.string(),
  entries: z.array(z.tuple([z.number().int().positive(), draft])),
})

// A reload hands unsent drafts to the same tab and login only. Keep both storage I/O and
// serialization out of the keystroke path. Never include an in-flight user submission.
export function bindDrafts(session?: Session) {
  const key = 'nobot.unsent'
  try {
    const raw = sessionStorage.getItem(key)
    sessionStorage.removeItem(key)
    if (!session) return
    if (raw) {
      const saved = tabDrafts.parse(JSON.parse(raw))
      if (saved.account === session.account.id && saved.session === session.id) {
        for (const [id, entry] of saved.entries) drafts.set(id, entry)
      }
    }
  } catch {
    console.warn('Could not restore tab drafts.')
  }
  if (!session) return
  window.addEventListener(
    'pagehide',
    () => {
      const entries = Array.from(drafts).filter(([, entry]) => !sending.has(entry))
      try {
        if (entries.length)
          sessionStorage.setItem(key, JSON.stringify({ account: session.account.id, session: session.id, entries }))
        else sessionStorage.removeItem(key)
      } catch {
        console.warn('Could not save tab drafts.')
      }
    },
    { once: true },
  )
}

// The input subscribes to the whole draft. The conversation observes only upload state,
// mode changes and the identity of a failed submission.
function createDraft(id: number) {
  const listeners = new Set<() => void>()
  let value = drafts.get(id) ?? empty
  let outgoing: Draft | undefined
  function emit() {
    for (const listener of listeners) listener()
  }
  function visible() {
    return value === outgoing ? empty : value
  }
  function write(text: string, mode: Mode = 'ask', images = visible().images, files = visible().files) {
    value = { text, mode, images: images?.length ? images : undefined, files: files?.length ? files : undefined }
    if (text || mode !== 'ask' || value.images || value.files) drafts.set(id, value)
    else drafts.delete(id)
    emit()
  }
  function clear(expected: Draft) {
    if (value === expected && drafts.get(id) === expected) write('', 'ask', [], [])
  }
  return {
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    current: () => value,
    visible,
    write,
    clear,
    submit() {
      outgoing = value
      sending.add(value)
      emit()
      return outgoing
    },
    settle(saved: boolean) {
      const original = outgoing
      outgoing = undefined
      if (original) sending.delete(original)
      if (original && saved) clear(original)
      emit()
    },
  }
}
export type DraftBuffer = ReturnType<typeof createDraft>
export function useDraftBuffer(id: number) {
  const [buffer] = useState(() => createDraft(id))
  const mode = useSyncExternalStore(buffer.subscribe, () => buffer.visible().mode)
  const images = useSyncExternalStore(buffer.subscribe, () => buffer.visible().images)
  const files = useSyncExternalStore(buffer.subscribe, () => buffer.visible().files)
  return { buffer, mode, images, files }
}
