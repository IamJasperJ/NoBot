import { useState, useSyncExternalStore } from 'react'

import { z } from 'zod'
import type { Session } from '../../../shared/accounts.ts'
import { maxImages, playerContent } from '../../../shared/images.ts'
import { request } from '../api.ts'

const draft = z.strictObject({
  ...playerContent,
  mode: z.enum(['ask', 'player', 'narrator', 'comment']),
  // Keep ownership aligned by slot, including duplicate images and older drafts with no tickets.
  tickets: z.array(z.string().uuid().nullable()).max(maxImages).optional(),
})
export type Draft = z.infer<typeof draft>
export type Mode = Draft['mode']
const drafts = new Map<number, Draft>()
const empty: Draft = { mode: 'ask', text: '' }

// Chat deletion releases all of its tickets atomically, including drafts on offline devices.
export function discardDraft(id: number) {
  drafts.delete(id)
}

// Explicit removals and sends can outlive the connection. Releases are idempotent.
const pending = new Set<string>()
async function release(ticket: string) {
  pending.add(ticket)
  try {
    await request(`/images/drafts/${ticket}`, 'DELETE')
    pending.delete(ticket)
  } catch {
    console.warn('Draft image release pending. Will retry on reconnect.')
  }
}
function releaseDraft(value: Draft) {
  for (const ticket of value.tickets ?? []) if (ticket) void release(ticket)
}

const sending = new WeakSet<Draft>()
const tabDrafts = z.object({
  pending: z.array(z.string().uuid()).optional(),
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
        for (const ticket of saved.pending ?? []) pending.add(ticket)
        for (const [id, entry] of saved.entries) drafts.set(id, entry)
      }
    }
  } catch {
    console.warn('Could not restore tab drafts.')
  }
  if (!session) return
  function flush() {
    for (const ticket of pending) void release(ticket)
  }
  window.addEventListener('online', flush)
  // bindSession runs immediately after bindDrafts at sign-in.
  if (pending.size) queueMicrotask(flush)
  window.addEventListener(
    'pagehide',
    () => {
      const entries = Array.from(drafts).filter(([, entry]) => !sending.has(entry))
      try {
        if (entries.length || pending.size)
          sessionStorage.setItem(
            key,
            JSON.stringify({ account: session.account.id, session: session.id, entries, pending: [...pending] }),
          )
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
  function set(next: Draft) {
    value = next
    if (value.text || value.mode !== 'ask' || value.images || value.files) drafts.set(id, value)
    else discardDraft(id)
    emit()
  }
  function write(text: string, mode: Mode = 'ask', files = visible().files) {
    const { images, tickets } = visible()
    set({ text, mode, images, tickets, files: files?.length ? files : undefined })
  }
  function clear(expected: Draft) {
    if (value !== expected || drafts.get(id) !== expected) return
    releaseDraft(expected)
    set(empty)
  }
  return {
    id,
    addImage(url: string, ticket: string) {
      const source = visible()
      const images = source.images ?? []
      const tickets = source.tickets ?? images.map(() => null)
      set({ ...source, images: [...images, url], tickets: [...tickets, ticket] })
    },
    removeImage(index: number) {
      const source = visible()
      if (!source.images?.[index]) return
      const ticket = source.tickets?.[index]
      const images = source.images.filter((_, i) => i !== index)
      const tickets = source.tickets?.filter((_, i) => i !== index)
      set({ ...source, images: images.length ? images : undefined, tickets: tickets?.length ? tickets : undefined })
      if (ticket) void release(ticket)
    },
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
      if (original && value !== original) releaseDraft(original)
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
